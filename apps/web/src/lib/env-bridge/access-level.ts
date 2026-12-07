/**
 * THE ACCESS LEVEL, delivered (LEN-8).
 *
 * A computer's access level — Files only, Ask me, Full access (LEN-7) — is
 * the owner's choice, stored by PageSpace on `drive_env_local.accessLevel`.
 * The machine is the one that applies it, so it has to be TOLD, and told in
 * a way neither a stray client nor a compromised replica could forge: an
 * `access_level` frame, server-signed under its OWN domain
 * (`access-level/v1`) over `{envId, enrollmentId, keyId, issuedAt, level}` by
 * the key the enrollment pinned, goes over the env's live, AUTHORIZED socket.
 * The machine verifies it against its pinned key, applies it at once, and
 * answers with a machine-signed `access_level_result { envId, issuedAt,
 * level, effectiveLevel, applied }`, correlated on
 * `access-level:<envId>:<issuedAt>` through the same ack machinery a pause
 * uses. `effectiveLevel` is the level the machine REALLY runs at once its own
 * policy file is taken into account (a policy can lower the level and never
 * raise it; `null` = it has no usable policy and runs nothing), and it is the
 * only thing that is ever recorded as what the owner sees.
 *
 * **Honest about reach**, exactly as a pause is: `acknowledged` carries what
 * the MACHINE signed; `not_applied` means the machine answered that it holds
 * a NEWER update (it never moves back to an older one); `unacknowledged`
 * means the frame went out and no genuine ack came back in time — the machine
 * may still be running the level it had; `no_live_socket` means this replica
 * does not hold the socket. Nothing here is ever reported as applied without
 * the machine's signature saying so.
 *
 * **Delivered on every connect and retried until acknowledged.** The socket
 * route delivers after each hello, the owner's PATCH delivers at once, and
 * the heartbeat path delivers again whenever the row carries a level this
 * socket's machine has not yet acknowledged — so a change made on another
 * replica, or an ack that was lost, still lands within one ping interval.
 * Each socket remembers the level the machine ACKED (set only from the
 * verified `access_level_result`, never from the send) and whether a delivery
 * is in flight (one at a time). An older frame is harmless: the machine
 * refuses it as stale and the next heartbeat sends a fresh one.
 *
 * **A computer with no level** (paired before levels existed) is delivered
 * nothing: its level is not chosen, and nothing is widened by guessing. The
 * owner picks one — in the environment's settings, or in the one dialog
 * Desktop shows on its next connect — and from then on it travels this way.
 */
import type { WebSocket } from 'ws';
import { encodeAccessLevelForSigning, type AccessLevelFrame, type MachineResultFrame } from '@pagespace/lib/env-bridge/machine-signatures';
import { parseAccessLevel, type AccessLevel } from '@pagespace/lib/env-bridge/access-level';
import type { ServerSigningKeyring } from '@pagespace/lib/env-bridge/server-signing-key';
import { loadServerSigningKeyring } from '@pagespace/lib/auth/env-bridge-signing-key';
import { logger } from '@pagespace/lib/logging/logger-config';
import { getEnvConnection, getEnvConnectionMetadata, isEnvAuthorized, markEnvAccessLevelAcked, markEnvAccessLevelInFlight } from '@/lib/websocket/ws-env-connections';
import { EnvBridgeError, getEnvBridgeClient } from '@/lib/env-bridge/bridge-client';
import { getDriveEnvStore, recordEnvEffectiveAccessLevel } from '@/lib/drive-envs/drive-envs-runtime';

let accessLevelLogger: ReturnType<typeof logger.child> | null = null;
function log(): ReturnType<typeof logger.child> {
  accessLevelLogger ??= logger.child({ component: 'env-bridge-access-level' });
  return accessLevelLogger;
}

/** How long the server waits for the machine's signed ack before reporting `unacknowledged`. */
export const ACCESS_LEVEL_ACK_TIMEOUT_MS = 5_000;

export type AccessLevelAck = Extract<MachineResultFrame, { type: 'access_level_result' }>;

export interface AccessLevelFrameInput {
  envId: string;
  enrollmentId: string;
  /** `drive_env_local.serverKeyId` — the ONLY key that may sign this update. */
  serverKeyId: string | null;
  /** ms since epoch; what makes an older update stale on the machine. */
  issuedAt: number;
  /** `drive_env_local.accessLevel`, parsed. */
  level: AccessLevel;
}

/** The signed level update for this enrollment, or `signing_key_unavailable` — never a signature under another key. */
export function buildAccessLevelFrame(input: AccessLevelFrameInput, keyring: Pick<ServerSigningKeyring, 'get'>): { ok: true; frame: AccessLevelFrame; keyId: string } | { ok: false; reason: 'signing_key_unavailable' } {
  const key = input.serverKeyId === null ? null : keyring.get(input.serverKeyId);
  if (!key) return { ok: false, reason: 'signing_key_unavailable' };
  const sig = Buffer.from(key.sign(encodeAccessLevelForSigning({ envId: input.envId, enrollmentId: input.enrollmentId, keyId: key.keyId, issuedAt: input.issuedAt, level: input.level }))).toString('base64');
  return { ok: true, frame: { type: 'access_level', sig, issuedAt: input.issuedAt, level: input.level }, keyId: key.keyId };
}

export type AccessLevelNotifyOutcome =
  /** The machine's SIGNED ack: it applied this level, and runs at `effectiveLevel` once its policy file is taken into account. */
  | { kind: 'acknowledged'; level: AccessLevel; effectiveLevel: AccessLevel | null }
  /** The machine answered, signed, that it did NOT apply this update: it holds a newer one and never moves back. */
  | { kind: 'not_applied'; level: AccessLevel }
  /** Sent, but no genuine ack within the deadline: the machine may still be running the level it had. */
  | { kind: 'unacknowledged'; reason: string }
  /** This replica holds no socket for the env; the holder delivers on its next heartbeat. */
  | { kind: 'no_live_socket' }
  | { kind: 'unauthorized_socket' }
  | { kind: 'signing_key_unavailable' }
  /** A delivery is already awaiting its ack on this socket: one at a time. */
  | { kind: 'delivery_in_flight' }
  /** The machine already acknowledged this exact level on this socket: nothing to send. */
  | { kind: 'already_acknowledged' };

export interface AccessLevelNotifyDeps {
  getConnection: (envId: string) => WebSocket | undefined;
  isAuthorized: (ws: WebSocket) => boolean;
  /** The level the machine has ACKED on this socket, if any — the once-per-level guard. */
  ackedLevel: (ws: WebSocket) => AccessLevel | undefined;
  /** Whether a delivery is awaiting its ack on this socket. */
  inFlight: (ws: WebSocket) => boolean;
  markInFlight: (ws: WebSocket, inFlight: boolean) => void;
  /** Set ONLY from the machine's verified ack. */
  markAcked: (ws: WebSocket, level: AccessLevel) => void;
  /** Record the level the machine says it applies (only ever the lower of it and the row's level). */
  recordEffective: (input: { envId: string; acked: AccessLevel; reported: AccessLevel }) => Promise<unknown>;
  keyring: () => Pick<ServerSigningKeyring, 'get'>;
  /** Send the frame and await the machine's verified ack (production: `EnvBridgeClient.awaitAccessLevelAck`). */
  awaitAck: (input: { envId: string; issuedAt: number; ws: WebSocket; frame: AccessLevelFrame; timeoutMs: number }) => Promise<AccessLevelAck>;
  timeoutMs?: number;
}

/** Push the signed level update over the env's live, AUTHORIZED socket on this replica (one at a time) and await the machine's SIGNED ack. Never throws. */
export async function notifyMachineOfAccessLevel(input: AccessLevelFrameInput, deps: AccessLevelNotifyDeps): Promise<AccessLevelNotifyOutcome> {
  const ws = deps.getConnection(input.envId);
  if (!ws || (ws.readyState !== 0 && ws.readyState !== 1)) return { kind: 'no_live_socket' };
  if (!deps.isAuthorized(ws)) return { kind: 'unauthorized_socket' };
  if (deps.ackedLevel(ws) === input.level) return { kind: 'already_acknowledged' };
  if (deps.inFlight(ws)) return { kind: 'delivery_in_flight' };
  const built = buildAccessLevelFrame(input, deps.keyring());
  if (!built.ok) {
    log().error('Enrollment pinned a signing key that is no longer loaded; access level not sent', { envId: input.envId, serverKeyId: input.serverKeyId, action: 'access_level_key_unavailable' });
    return { kind: 'signing_key_unavailable' };
  }
  // In flight BEFORE the send, so two callers do not double-deliver; the ACK marker is set only by the machine's signed answer.
  deps.markInFlight(ws, true);
  try {
    const ack = await deps.awaitAck({ envId: input.envId, issuedAt: input.issuedAt, ws, frame: built.frame, timeoutMs: deps.timeoutMs ?? ACCESS_LEVEL_ACK_TIMEOUT_MS });
    deps.markInFlight(ws, false);
    // The ack is bound to this update by its signature and correlation id; the level is checked again so nothing but this update could be read as its answer.
    if (!ack.applied || ack.level !== input.level) {
      log().warn('Machine did not apply the access-level update; it holds a newer one and will be told again on the next heartbeat', { envId: input.envId, level: input.level, action: 'access_level_not_applied' });
      return { kind: 'not_applied', level: ack.level };
    }
    deps.markAcked(ws, input.level);
    // What the owner reads is what the MACHINE says it applies. A failure to record is logged: the level is in force on the machine regardless.
    if (ack.effectiveLevel !== null) {
      await deps.recordEffective({ envId: input.envId, acked: input.level, reported: ack.effectiveLevel }).catch((error: unknown) => {
        log().error('Access level acknowledged but the effective level could not be recorded', { envId: input.envId, effectiveLevel: ack.effectiveLevel, error: error instanceof Error ? error.message : String(error), action: 'access_level_record_failed' });
      });
    }
    log().info('Machine acknowledged the access level', { envId: input.envId, level: input.level, effectiveLevel: ack.effectiveLevel, action: 'access_level_acknowledged' });
    return { kind: 'acknowledged', level: input.level, effectiveLevel: ack.effectiveLevel };
  } catch (error) {
    // Not acked: forget the attempt so the next heartbeat (or PATCH) sends again.
    deps.markInFlight(ws, false);
    const reason = error instanceof EnvBridgeError ? error.kind : error instanceof Error ? error.message : String(error);
    log().warn('Access level not acknowledged by the machine; will resend on the next heartbeat', { envId: input.envId, level: input.level, reason, action: 'access_level_unacknowledged' });
    return { kind: 'unacknowledged', reason };
  }
}

/** The production deps: this replica's registry, the ring (read per call), the bridge client's ack correlation, the store's record. */
export function productionAccessLevelDeps(): AccessLevelNotifyDeps {
  return {
    getConnection: getEnvConnection,
    isAuthorized: isEnvAuthorized,
    ackedLevel: (ws) => getEnvConnectionMetadata(ws)?.accessLevelAcked,
    inFlight: (ws) => getEnvConnectionMetadata(ws)?.accessLevelInFlight === true,
    markInFlight: markEnvAccessLevelInFlight,
    markAcked: markEnvAccessLevelAcked,
    recordEffective: (input) => recordEnvEffectiveAccessLevel(input),
    awaitAck: (ack) => getEnvBridgeClient().awaitAccessLevelAck(ack),
    keyring: () => {
      try {
        return loadServerSigningKeyring();
      } catch (error) {
        log().error('Signing key ring unavailable during an access-level delivery', { error: error instanceof Error ? error.message : String(error), action: 'access_level_keyring_error' });
        return { get: () => null };
      }
    },
  };
}

export type DeliverAccessLevelResult = { ok: true; machine: AccessLevelNotifyOutcome } | { ok: false; reason: 'not_found' | 'revoked' | 'not_set' };

/**
 * Deliver the env's CURRENT access level to its machine through the
 * production seams — after a hello, from the owner's PATCH (this replica) and
 * from the heartbeat path (whichever replica holds the socket). Reads the
 * level from the row so every caller delivers the same one.
 */
export async function deliverEnvAccessLevel(input: { envId: string }): Promise<DeliverAccessLevelResult> {
  const row = await (await getDriveEnvStore()).findLocalByEnvId(input.envId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.revokedAt !== null) return { ok: false, reason: 'revoked' };
  // A computer paired before levels existed carries none — and a value that is not one of the three is none too: nothing is sent, nothing is guessed.
  const level = parseAccessLevel(row.accessLevel);
  if (level === null) return { ok: false, reason: 'not_set' };
  const machine = await notifyMachineOfAccessLevel(
    { envId: input.envId, enrollmentId: row.enrollmentId, serverKeyId: row.serverKeyId, issuedAt: Date.now(), level },
    productionAccessLevelDeps(),
  );
  return { ok: true, machine };
}
