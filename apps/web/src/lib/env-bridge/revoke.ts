/**
 * Revoke a local environment's machine — the apps/web adapter for
 * `revokeLocalDriveEnv` (Codex C4: all three legs, or it is not a revoke):
 *
 *   1. `drive_env_local.revokedAt` stamped (store CAS);
 *   2. every session with `resourceType = 'drive_env' AND resourceId = envId`
 *      revoked (`sessionService.revokeResourceSessions`) — the `env:bridge`
 *      socket tokens die now, not at their TTL;
 *   3. the machine told: a server-signed `revoke` frame — signed by the key
 *      this ENROLLMENT pinned, binding `{envId, enrollmentId, keyId, issuedAt}`
 *      (`encodeRevokeForSigning`, the bytes the daemon verifies) — pushed over
 *      the live socket on this replica, then the socket closed 1008 and
 *      unregistered so its in-flight requests fail `disconnected` at once.
 *
 * Leg 3 is best-effort and reported, never thrown: a socket on another
 * replica is closed by the 5-minute revalidation once leg 2 killed its
 * token; a socket that has not completed its hello is closed WITHOUT a
 * frame (nothing is ever sent to an unauthorized socket); a pinned key that
 * is no longer loaded closes WITHOUT a frame rather than signing under
 * another key (Codex C10).
 */
import type { WebSocket } from 'ws';
import { encodeFrame } from '@pagespace/lib/env-bridge/frame-codec';
import { encodeApprovalRevokeForSigning, encodeRevokeForSigning, type RevokeFrame } from '@pagespace/lib/env-bridge/machine-signatures';
import type { ServerSigningKeyring } from '@pagespace/lib/env-bridge/server-signing-key';
import { loadServerSigningKeyring } from '@pagespace/lib/auth/env-bridge-signing-key';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { revokeLocalDriveEnv, type RevokeLocalDriveEnvResult, type RevokeMachineNotifyOutcome } from '@pagespace/lib/services/drive-envs/local-env-revoke';
import { logger } from '@pagespace/lib/logging/logger-config';
import { closePendingEnvConnections, getEnvConnection, isEnvAuthorized, unregisterEnvConnection } from '@/lib/websocket/ws-env-connections';
import { EnvBridgeError, getEnvBridgeClient } from '@/lib/env-bridge/bridge-client';
import { getDriveEnvStore, listUnacknowledgedEnvApprovalRevokes, markEnvApprovalAcknowledged } from '@/lib/drive-envs/drive-envs-runtime';
import { APPROVAL_MIRROR_LIST_LIMIT } from '@pagespace/lib/services/drive-envs/approval-mirror-store';

export const ENV_REVOKED_CLOSE_CODE = 1008;
export const ENV_REVOKED_CLOSE_REASON = 'Environment revoked';

/** Built on first use, never at import (see ws-env-connections.ts for why). */
let revokeLogger: ReturnType<typeof logger.child> | null = null;
function log(): ReturnType<typeof logger.child> {
  revokeLogger ??= logger.child({ component: 'env-bridge-revoke' });
  return revokeLogger;
}

export interface RevokeFrameInput {
  envId: string;
  enrollmentId: string;
  /** `drive_env_local.serverKeyId` — the ONLY key that may sign this revoke. */
  serverKeyId: string | null;
  issuedAt: number;
  reason: string;
}

/** The signed revoke frame for this enrollment, or `signing_key_unavailable` — never a signature under another key. */
export function buildRevokeFrame(input: RevokeFrameInput, keyring: Pick<ServerSigningKeyring, 'get'>): { ok: true; frame: RevokeFrame; keyId: string } | { ok: false; reason: 'signing_key_unavailable' } {
  const key = input.serverKeyId === null ? null : keyring.get(input.serverKeyId);
  if (!key) return { ok: false, reason: 'signing_key_unavailable' };
  const sig = Buffer.from(key.sign(encodeRevokeForSigning({ envId: input.envId, enrollmentId: input.enrollmentId, keyId: key.keyId, issuedAt: input.issuedAt }))).toString('base64');
  return { ok: true, frame: { type: 'revoke', sig, issuedAt: input.issuedAt, reason: input.reason }, keyId: key.keyId };
}

export interface NotifyMachineDeps {
  getConnection: (envId: string) => WebSocket | undefined;
  isAuthorized: (ws: WebSocket) => boolean;
  unregister: (envId: string, ws: WebSocket) => boolean;
  keyring: () => Pick<ServerSigningKeyring, 'get'>;
}

/** Leg 3 against injected socket/registry/keyring seams. Never throws. */
export async function notifyMachineOfRevoke(input: RevokeFrameInput, deps: NotifyMachineDeps): Promise<RevokeMachineNotifyOutcome> {
  const ws = deps.getConnection(input.envId);
  if (!ws || (ws.readyState !== 0 && ws.readyState !== 1)) return 'no_live_socket';

  let outcome: RevokeMachineNotifyOutcome;
  if (!deps.isAuthorized(ws)) {
    outcome = 'closed_unauthorized_socket';
  } else {
    const built = buildRevokeFrame(input, deps.keyring());
    if (built.ok) {
      try {
        ws.send(encodeFrame(built.frame));
        outcome = 'sent_and_closed';
      } catch (error) {
        log().warn('Revoke frame send failed; closing anyway', { envId: input.envId, error: error instanceof Error ? error.message : String(error), action: 'revoke_send_failed' });
        outcome = 'closed_unsigned_key_unavailable';
      }
    } else {
      log().error('Enrollment pinned a signing key that is no longer loaded; closing without a revoke frame', { envId: input.envId, serverKeyId: input.serverKeyId, action: 'revoke_key_unavailable' });
      outcome = 'closed_unsigned_key_unavailable';
    }
  }
  try {
    ws.close(ENV_REVOKED_CLOSE_CODE, ENV_REVOKED_CLOSE_REASON);
  } catch (error) {
    log().warn('Error closing revoked socket', { envId: input.envId, error: error instanceof Error ? error.message : String(error), action: 'revoke_close_error' });
  }
  // Through the CAS: fails this env's in-flight requests now rather than on the close event.
  deps.unregister(input.envId, ws);
  return outcome;
}

/** Revokes are rare: read the ring each time so a rotation is honoured without a restart. */
function loadKeyring(): ServerSigningKeyring {
  return loadServerSigningKeyring();
}

/** Revoke through the production seams. `reason` is recorded on the sessions (prefixed) and sent to the machine. */
export async function revokeLocalEnv(input: { envId: string; reason: string }): Promise<RevokeLocalDriveEnvResult> {
  const store = await getDriveEnvStore();
  return revokeLocalDriveEnv({
    envId: input.envId,
    reason: input.reason,
    deps: {
      store,
      now: () => new Date(),
      revokeSessions: ({ envId, reason }) => sessionService.revokeResourceSessions('drive_env', envId, `env_bridge_${reason}`),
      notifyMachine: async (machine) => {
        const outcome = await notifyMachineOfRevoke(machine, {
          getConnection: getEnvConnection,
          isAuthorized: isEnvAuthorized,
          unregister: unregisterEnvConnection,
          keyring: () => {
            try {
              return loadKeyring();
            } catch (error) {
              // No key configured at all: nothing can sign; the socket still closes.
              log().error('Signing key ring unavailable during revoke', { envId: machine.envId, error: error instanceof Error ? error.message : String(error), action: 'revoke_keyring_error' });
              return { get: () => null };
            }
          },
        });
        // Any other socket of this env still waiting for its hello ends too.
        closePendingEnvConnections(machine.envId, ENV_REVOKED_CLOSE_CODE, ENV_REVOKED_CLOSE_REASON);
        return outcome;
      },
    },
  });
}

// ---- revoking ONE approval (GA wave 2, leaf 8) ---------------------------------

export interface ApprovalRevokeFrameInput extends RevokeFrameInput {
  /** The durable approval to delete on the machine — the challenge id the click was answered under. */
  approvalId: string;
}

/**
 * The signed frame that deletes ONE approval on the machine: signed under the
 * approval-revoke domain over `{envId, enrollmentId, keyId, issuedAt,
 * approvalId}` by the key this enrollment pinned. The daemon deletes exactly
 * that entry and stays connected; nothing on this path touches the key. This
 * frame can only delete — but it is not the only way the server can affect an
 * approval: a click it signs adds one, for a request the machine itself froze,
 * and that is the signed-in session's trust (ADR 0010, accepted consequence).
 * The machine file is authoritative for allow.
 */
export function buildApprovalRevokeFrame(input: ApprovalRevokeFrameInput, keyring: Pick<ServerSigningKeyring, 'get'>): { ok: true; frame: RevokeFrame; keyId: string } | { ok: false; reason: 'signing_key_unavailable' } {
  const key = input.serverKeyId === null ? null : keyring.get(input.serverKeyId);
  if (!key) return { ok: false, reason: 'signing_key_unavailable' };
  const sig = Buffer.from(key.sign(encodeApprovalRevokeForSigning({ envId: input.envId, enrollmentId: input.enrollmentId, keyId: key.keyId, issuedAt: input.issuedAt, approvalId: input.approvalId }))).toString('base64');
  return { ok: true, frame: { type: 'revoke', sig, issuedAt: input.issuedAt, reason: input.reason, approvalId: input.approvalId }, keyId: key.keyId };
}

export type ApprovalRevokeOutcome =
  /** The machine's SIGNED ack arrived: it deleted `removed` rows. The only outcome that proves a revoke. */
  | { kind: 'acknowledged'; removed: number }
  /** Sent, but no genuine ack within the deadline (or the socket dropped, or only a forged ack arrived): the machine may still hold it. */
  | { kind: 'unacknowledged'; reason: string }
  | { kind: 'no_live_socket' }
  | { kind: 'unauthorized_socket' }
  | { kind: 'signing_key_unavailable' }
  | { kind: 'send_failed' };

/** How long the server waits for the machine's ack before reporting `unacknowledged`. */
export const APPROVAL_REVOKE_ACK_TIMEOUT_MS = 5_000;

export interface ApprovalRevokeNotifyDeps extends Pick<NotifyMachineDeps, 'getConnection' | 'isAuthorized' | 'keyring'> {
  /** Send the frame and await the machine's verified ack (production: `EnvBridgeClient.awaitApprovalRevokeAck`). */
  awaitAck: (input: { envId: string; approvalId: string; ws: WebSocket; frame: RevokeFrame; timeoutMs: number }) => Promise<{ removed: number }>;
  timeoutMs?: number;
}

/**
 * Push a signed approval revoke over the env's live, AUTHORIZED socket on this
 * replica and wait for the machine's SIGNED acknowledgement (Codex P2 on
 * #2583). The socket stays open. Honest about reach: without a live socket,
 * or without a genuine ack before the deadline, the machine may still hold
 * the approval — the caller says so, never claiming a revoke it cannot prove.
 * (Wave 3 mirrors approvals server-side and replays unacknowledged revokes on
 * reconnect; this ack is what it keys on.)
 */
export async function notifyMachineOfApprovalRevoke(input: ApprovalRevokeFrameInput, deps: ApprovalRevokeNotifyDeps): Promise<ApprovalRevokeOutcome> {
  const ws = deps.getConnection(input.envId);
  if (!ws || (ws.readyState !== 0 && ws.readyState !== 1)) return { kind: 'no_live_socket' };
  if (!deps.isAuthorized(ws)) return { kind: 'unauthorized_socket' };
  const built = buildApprovalRevokeFrame(input, deps.keyring());
  if (!built.ok) {
    log().error('Enrollment pinned a signing key that is no longer loaded; approval revoke not sent', { envId: input.envId, approvalId: input.approvalId, serverKeyId: input.serverKeyId, action: 'approval_revoke_key_unavailable' });
    return { kind: 'signing_key_unavailable' };
  }
  try {
    const ack = await deps.awaitAck({ envId: input.envId, approvalId: input.approvalId, ws, frame: built.frame, timeoutMs: deps.timeoutMs ?? APPROVAL_REVOKE_ACK_TIMEOUT_MS });
    return { kind: 'acknowledged', removed: ack.removed };
  } catch (error) {
    const reason = error instanceof EnvBridgeError ? error.kind : error instanceof Error ? error.message : String(error);
    log().warn('Approval revoke not acknowledged by the machine', { envId: input.envId, approvalId: input.approvalId, reason, action: 'approval_revoke_unacknowledged' });
    return { kind: 'unacknowledged', reason };
  }
}

export type RevokeLocalEnvApprovalResult = { ok: true; machine: ApprovalRevokeOutcome } | { ok: false; reason: 'not_found' | 'revoked' };

/** Revoke ONE approval on a local env's machine through the production seams. */
export async function revokeLocalEnvApproval(input: { envId: string; approvalId: string; reason: string }): Promise<RevokeLocalEnvApprovalResult> {
  const store = await getDriveEnvStore();
  const row = await store.findLocalByEnvId(input.envId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.revokedAt !== null) return { ok: false, reason: 'revoked' };
  const machine = await notifyMachineOfApprovalRevoke(
    { envId: input.envId, enrollmentId: row.enrollmentId, serverKeyId: row.serverKeyId, issuedAt: Date.now(), reason: input.reason, approvalId: input.approvalId },
    {
      getConnection: getEnvConnection,
      isAuthorized: isEnvAuthorized,
      awaitAck: (ack) => getEnvBridgeClient().awaitApprovalRevokeAck(ack),
      keyring: () => {
        try {
          return loadKeyring();
        } catch (error) {
          log().error('Signing key ring unavailable during approval revoke', { envId: input.envId, error: error instanceof Error ? error.message : String(error), action: 'approval_revoke_keyring_error' });
          return { get: () => null };
        }
      },
    },
  );
  return { ok: true, machine };
}

/**
 * The reconnect REPLAY (GA wave 3, leaf 5 — closes the gap wave 2 declared).
 * A revoke that found no live socket, or got no signed ack, left the machine
 * holding the approval. On the daemon's `hello` the socket route calls this
 * INSIDE `EnvBridgeClient.withHold(envId, …)`, so every revoke the mirror
 * still owes the machine is sent — and its signed ack awaited — before the
 * first grant for that env is signed. A row is stamped acknowledged only on
 * the machine's `approval_revoke_result`; one that is still not acked stays
 * owed and is replayed on the next hello. Never throws.
 *
 * The caller decides what an unfinished replay means: `owed > acknowledged`
 * leaves the env BLOCKED (grants refused `revoke_pending`, socket closed so
 * the daemon reconnects and this runs again — Codex P1, review round 1).
 */
export async function replayUnacknowledgedApprovalRevokes(input: { envId: string; enrollmentId: string; serverKeyId: string | null; ws: WebSocket; now?: number }): Promise<{ owed: number; acknowledged: number }> {
  // The reader returns at most one PAGE. A full page may hide more debt behind
  // it, so the replay drains page by page until a short page proves nothing is
  // left (Codex P1 on #2590: releasing the hold after one page of 100 left
  // later revokes authoritative on the machine).
  let owed = 0;
  let acknowledged = 0;
  for (;;) {
    let rows: Awaited<ReturnType<typeof listUnacknowledgedEnvApprovalRevokes>>;
    try {
      rows = await listUnacknowledgedEnvApprovalRevokes(input.envId);
    } catch (error) {
      // Fail closed: an unreadable ledger is an unknown debt. Reported as one more owed than acknowledged, so the env stays blocked (Codex P1, review round 1).
      log().error('Could not read owed approval revokes for replay', { envId: input.envId, error: error instanceof Error ? error.message : String(error), action: 'approval_replay_read_failed' });
      return { owed: owed + 1, acknowledged };
    }
    let pageSettled = true;
    for (const row of rows) {
      const outcome = await notifyMachineOfApprovalRevoke(
        { envId: input.envId, enrollmentId: input.enrollmentId, serverKeyId: input.serverKeyId, issuedAt: input.now ?? Date.now(), reason: 'replayed_after_reconnect', approvalId: row.id },
        {
          // THIS socket, not the registry: the hello is being processed and the replay must go where the hello came from.
          getConnection: () => input.ws,
          isAuthorized: isEnvAuthorized,
          awaitAck: (ack) => getEnvBridgeClient().awaitApprovalRevokeAck(ack),
          keyring: () => {
            try {
              return loadKeyring();
            } catch (error) {
              log().error('Signing key ring unavailable during approval replay', { envId: input.envId, error: error instanceof Error ? error.message : String(error), action: 'approval_replay_keyring_error' });
              return { get: () => null };
            }
          },
        },
      );
      if (outcome.kind === 'acknowledged') {
        acknowledged += 1;
        try {
          await markEnvApprovalAcknowledged({ id: row.id, envId: input.envId, removed: outcome.removed });
        } catch (error) {
          // The machine dropped it, so it counts as acknowledged; but the row is still listed, so the next page cannot be trusted to be new.
          pageSettled = false;
          log().error('Approval replay acknowledged but the mirror stamp failed; it will replay again', { envId: input.envId, approvalId: row.id, error: error instanceof Error ? error.message : String(error), action: 'approval_replay_stamp_failed' });
        }
      } else {
        pageSettled = false;
        log().warn('Approval revoke replay not acknowledged; still owed', { envId: input.envId, approvalId: row.id, outcome: outcome.kind, action: 'approval_replay_unacknowledged' });
      }
    }
    owed += rows.length;
    // A short page is the end of the debt.
    if (rows.length < APPROVAL_MIRROR_LIST_LIMIT) return { owed, acknowledged };
    // A full page that did not settle cannot be paged past (its rows are still
    // listed first); whatever lies behind it is unknown debt, so the env stays blocked.
    if (!pageSettled) return { owed: owed + 1, acknowledged };
  }
}
