/**
 * The frozen request as the wire carries it — the same object the card renders
 * and the machine signed into `grant_denied` (GA wave 2).
 *
 * When a machine freezes a request for its owner's click it answers
 * `ask_pending:<id>` carrying this projection of the exact normalised request
 * it froze. The owner's click comes back as a fresh grant with a server-signed
 * `approvalIntent { challengeId }`, and the daemon byte-compares the re-issued
 * request against THIS projection (`canonicalizeArgs` over it): only a match
 * runs. So the projection is defined ONCE, here, because it is load-bearing
 * twice — what the card shows is exactly what the click is compared against —
 * and a field the frozen request gains later is covered without an edit here.
 *
 * This is all that remains of `owner-approval.ts`. Until 2026-12 that module
 * also derived a WebAuthn challenge from this projection and verified the
 * owner's assertion against passkeys pinned at enrolment ("hardening B"). The
 * founder ruled that no request asks for re-authentication, so the click is
 * trusted on the signed-in owner's session (ADR 0010). What did NOT change is
 * the property this projection exists for: the machine runs only the exact
 * request it froze — the challenge lookup, the byte-compare and the expiry check
 * all stand. The scope of an approval is not bound here: it is the server's
 * word, stored as signed (ADR 0010, accepted consequence).
 *
 * Pure by construction: no clock, no I/O.
 */
import type { PendingApproval } from './frame-codec';
import type { NormalizedRequest } from './decide-execution';

/** The frozen request as the wire carries it — the same object the card renders and the machine signed into `grant_denied`. */
export type OwnerApprovalRequest = PendingApproval['request'];

/**
 * The daemon's `NormalizedRequest` projected to the wire shape. Fresh copies
 * of the arrays and the env map, so freezing the normalised request does not
 * freeze the wire one.
 */
export function pendingRequestForWire(request: NormalizedRequest): OwnerApprovalRequest {
  return {
    op: request.op,
    ...(request.cmd !== undefined && { cmd: request.cmd }),
    ...(request.args !== undefined && { args: [...request.args] }),
    cwd: request.cwd,
    paths: [...request.paths],
    // Index-aligned with `paths`, for `fs_write` only (hardening A1). Carried
    // because this projection is BOTH what the card renders and what the
    // click is byte-compared against: dropping it would hide the executable
    // bit from the owner AND leave the mode outside what their click
    // authorises.
    ...(request.writeModes !== undefined && { writeModes: [...request.writeModes] }),
    env: { ...request.env },
    timeoutMs: request.timeoutMs,
    maxBytes: request.maxBytes,
    clamped: request.clamped,
  };
}
