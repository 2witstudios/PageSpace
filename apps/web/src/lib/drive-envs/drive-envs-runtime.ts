/**
 * Production wiring for the drive-environment services (`@pagespace/lib`
 * services/drive-envs) — DI of the DB-backed store, the Sprites host, the payer
 * lookup and the permission checks.
 *
 * ZERO decision logic lives here, by the same mandate `agent-workspaces-runtime.ts`
 * states: every `if` below turns a null into another null. Anything that WEIGHS
 * facts lives in the pure planners (`drive-envs/plan-env-delete.ts`,
 * `plan-workspace-lifecycle.ts`) or in the centralized permission helpers, and
 * is merely executed by the services this module binds.
 *
 * The Sprites host is shared with the session runtime rather than re-created:
 * one process, one driver, and — more to the point — one place where the
 * Node-24/ESM-only `@fly/sprites` import is guarded.
 */

import { db } from '@pagespace/db/db';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { eq } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { users } from '@pagespace/db/schema/auth';
import { canRunCode } from '@pagespace/lib/services/sandbox/can-run-code';
import { isLocalEnvsEnabled } from '@pagespace/lib/services/drive-envs/local-envs-enabled';
import { computeTierForDrive } from '@pagespace/lib/billing/sandbox-eligibility';
import { toPersonalSubscriptionTier } from '@pagespace/lib/billing/subscription-tiers';
import {
  ensureDriveEnvSandbox,
  gateLocalEnvForRequester,
  type DriveEnvPayer,
} from '@pagespace/lib/services/drive-envs/env-provision-deps';
import type { LiveConnectionReader, LocalEnvGateVerdict } from '@pagespace/lib/services/drive-envs/local-env-gate';
import type {
  EnsureSpriteHolderSandboxResult,
  SpriteHolderProvisionIntent,
} from '@pagespace/lib/services/agent-workspaces/agent-workspace-sprite';
import {
  createDbDriveEnvStore,
  type DriveEnvRecord,
  type DriveEnvStore,
} from '@pagespace/lib/services/drive-envs/drive-envs-store';
import { createDbGrantAuditStore, toDriveEnvActivityDTO, GRANT_AUDIT_LIST_LIMIT, type GrantAuditStore } from '@pagespace/lib/services/drive-envs/grant-audit-store';
import { createDbApprovalMirrorStore, toDriveEnvApprovalDTO, APPROVAL_MIRROR_LIST_LIMIT, type ApprovalMirrorStore, type DriveEnvApprovalRecord, type RememberApprovalInput } from '@pagespace/lib/services/drive-envs/approval-mirror-store';
import type { DriveEnvApprovalDTO } from '@pagespace/lib/drive-envs/env-contract';
import type { DriveEnvActivityDTO } from '@pagespace/lib/drive-envs/env-contract';
import type { SessionEnvironment } from '@pagespace/lib/services/sandbox/environment-directory';
import {
  createDriveEnv,
  ensureHomeDriveEnv,
  listDriveEnvs,
  localFactsFor,
  renameDriveEnv,
  setLocalEnvServerPolicy,
  setLocalEnvPaused,
  setGlobalAssistantVisibility,
  deleteDriveEnv,
  rebuildDriveEnv,
  toDriveEnvDTO,
  type CreateDriveEnvResult,
  type EnsureHomeDriveEnvResult,
  type RenameDriveEnvResult,
  type SetLocalEnvServerPolicyResult,
  type SetLocalEnvPausedResult,
  type SetGlobalAssistantVisibilityResult,
  type DeleteDriveEnvResult,
  type RebuildDriveEnvResult,
} from '@pagespace/lib/services/drive-envs/drive-envs';
import type { DriveEnvDTO, DriveEnvServerPolicy } from '@pagespace/lib/drive-envs/env-contract';
import type { RevokeLocalDriveEnvResult } from '@pagespace/lib/services/drive-envs/local-env-revoke';
import type { PauseNotifyOutcome } from '@/lib/env-bridge/pause';
import { getDrivePolicies } from '@pagespace/lib/organizations/policy-reader';
import { getSandboxHost } from '@/lib/agent-workspaces/sandbox-host-runtime';
import { createHash, createPublicKey, randomBytes, verify as nodeVerify } from 'crypto';
import { createId } from '@paralleldrive/cuid2';
import { loadServerSigningKey } from '@pagespace/lib/auth/env-bridge-signing-key';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { listPasskeyPublicKeys, PASSKEY_CONFIG } from '@pagespace/lib/auth/passkey-service';
import { MACHINE_CREDENTIAL_AUTHENTICATION } from '@pagespace/lib/auth/authentication-evidence';
import {
  enrollLocalDriveEnv,
  issueLocalEnvChallenge,
  redeemLocalEnvChallenge,
  reissueLocalEnvEnrollmentCode,
  type LocalEnvIdentityDeps,
  type LocalEnvIdentityServiceDeps,
  type EnrollLocalDriveEnvResult,
  type IssueLocalEnvChallengeResult,
  type RedeemLocalEnvChallengeResult,
  type ReissueLocalEnvEnrollmentCodeResult,
} from '@pagespace/lib/services/drive-envs/drive-envs';
import { admitDriveComputeCreator, admitDriveOrgActive } from '@pagespace/lib/billing/compute-gate';
import { isOrgLapsedForDrive } from '@pagespace/lib/organizations/status';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

export { toDriveEnvDTO };
export type { DriveEnvDTO };

// ---------------------------------------------------------------------------
// Lazy singleton — the store reconnects to one DB pool; it is built on first
// use so importing this module does no DB work.
// ---------------------------------------------------------------------------

let envStorePromise: Promise<DriveEnvStore> | null = null;

/**
 * This replica's bridge-socket registry reading, loaded lazily: the registry
 * builds its logger at import, and this runtime is imported by many suites
 * that stub the logging module — the same reason the sandbox host is loaded
 * with `await import()` rather than statically.
 */
async function liveConnectionReader(): Promise<LiveConnectionReader> {
  const { readEnvLiveConnection } = await import('@/lib/websocket/ws-env-connections');
  return readEnvLiveConnection;
}

export function getDriveEnvStore(): Promise<DriveEnvStore> {
  envStorePromise ??= createDbDriveEnvStore();
  return envStorePromise;
}

let grantAuditStorePromise: Promise<GrantAuditStore> | null = null;

/** ONE env's activity, newest first — the panel's read. Access is the ROUTE's (owner-only); this only projects. */
export async function listEnvActivity(input: { envId: string; limit?: number }): Promise<DriveEnvActivityDTO[]> {
  const rows = await (await getGrantAuditStore()).listForEnv({ envId: input.envId, limit: input.limit ?? GRANT_AUDIT_LIST_LIMIT });
  return rows.map(toDriveEnvActivityDTO);
}

let approvalMirrorPromise: Promise<ApprovalMirrorStore> | null = null;

/** The approval MIRROR (GA wave 3, leaf 5): visibility and revocation only; the seam route tests mock. */
export function getApprovalMirrorStore(): Promise<ApprovalMirrorStore> {
  approvalMirrorPromise ??= createDbApprovalMirrorStore();
  return approvalMirrorPromise;
}

/** The click ran and the machine remembered: mirror it. Never throws — the click's answer does not depend on the mirror. */
export async function rememberEnvApproval(input: RememberApprovalInput): Promise<DriveEnvApprovalRecord | null> {
  try {
    return await (await getApprovalMirrorStore()).remember(input);
  } catch (error) {
    loggers.api.error('Approval mirror write failed', error instanceof Error ? error : new Error(String(error)));
    return null;
  }
}

export async function markEnvApprovalRevoked(input: { id: string; envId: string; by: string }): Promise<DriveEnvApprovalRecord | null> {
  return (await getApprovalMirrorStore()).markRevoked({ id: input.id, envId: input.envId, by: input.by, now: new Date() });
}

export async function markEnvApprovalAcknowledged(input: { id: string; envId: string; removed: number }): Promise<DriveEnvApprovalRecord | null> {
  return (await getApprovalMirrorStore()).markAcknowledged({ id: input.id, envId: input.envId, removed: input.removed, now: new Date() });
}

/** A hello from daemon process `epoch` (Codex P2 #7): expire this env's session-scoped mirror rows held by any other process. */
export async function expireSessionEnvApprovalsForOtherEpoch(input: { envId: string; epoch: string }): Promise<number> {
  return (await getApprovalMirrorStore()).expireSessionRowsForOtherEpoch({ envId: input.envId, epoch: input.epoch, now: new Date() });
}

/** Revokes owed to the machine — what the socket route replays on the daemon's hello. */
export async function listUnacknowledgedEnvApprovalRevokes(envId: string): Promise<DriveEnvApprovalRecord[]> {
  return (await getApprovalMirrorStore()).listUnacknowledgedRevokes(envId);
}

/** ONE env's approvals in force — the drive settings read (owner-only at the route). */
export async function listEnvApprovals(envId: string): Promise<DriveEnvApprovalDTO[]> {
  const rows = await (await getApprovalMirrorStore()).listActiveForEnv({ envId, now: new Date(), limit: APPROVAL_MIRROR_LIST_LIMIT });
  return rows.map((row) => toDriveEnvApprovalDTO(row));
}

/** Approvals in force across every machine the user OWNS — the account page's read, selected by owner in the store. */
export async function listOwnerApprovals(ownerId: string): Promise<DriveEnvApprovalDTO[]> {
  const rows = await (await getApprovalMirrorStore()).listActiveForOwner({ ownerId, now: new Date(), limit: APPROVAL_MIRROR_LIST_LIMIT });
  return rows.map((row) => toDriveEnvApprovalDTO(row, { driveId: row.driveId, envName: row.envName, envLabel: row.envLabel }));
}

/** Every machine the user OWNS across drives, as DTOs with their drive — the account page's read. */
export async function listOwnerMachines(ownerId: string): Promise<Array<{ env: DriveEnvDTO; driveId: string }>> {
  const [store, liveConnection] = await Promise.all([getDriveEnvStore(), liveConnectionReader()]);
  const rows = await store.listLocalByOwner(ownerId);
  const now = Date.now();
  return rows.map(({ env, local }) => ({ env: toDriveEnvDTO(env, localFactsFor(env, local, liveConnection(env.id), now)), driveId: env.driveId }));
}

/**
 * Every environment the GLOBAL ASSISTANT may reach for this user — the backing
 * read for `list_environments` and for `GET /api/env-bridge/environments`
 * (leaf B).
 *
 * BOTH conditions are the store's, in SQL: the caller owns the machine AND the
 * environment is visible to the global assistant. Ownership is the real access
 * filter and is deliberately NOT drive membership — a drive relationship is not
 * an entitlement to every row inside it (PR #2609) — which is also why a
 * machine in a drive the owner has since left is still listed: it is their
 * computer.
 */
export async function listGlobalAssistantEnvironments(
  /** Who is asking; code execution in each cloud env's drive is asked of their credential. */
  actor: AccessActor,
  /**
   * The acting ORIGIN, threaded so discovery asks `canRunCode` the identical
   * question resolution will. Without it an agent-origin call saw a laxer list
   * than the next call would honour — not a hole (the stricter side is the one
   * that authorizes) but exactly the drift this whole arrangement exists to
   * prevent. Defaults to a user-origin view for the registration-time caller,
   * which has no request to take an origin from.
   */
  origin: { requestOrigin?: 'user' | 'agent'; agentPageId?: string } = {},
): Promise<Array<{ id: string; label: string; substrate: 'sprite' | 'local'; driveId: string }>> {
  const { requestOrigin = 'user', agentPageId } = origin;
  const userId = actor.userId;
  const store = await getDriveEnvStore();

  // **`LOCAL_ENVS_ENABLED` gates LOCAL MACHINES ONLY**, and this is the ONE
  // place that decides it, so discovery, resolution and the eligibility strip
  // cannot answer differently.
  //
  // It is the cloud opt-in for exposing PERSONAL HARDWARE to a shared drive
  // (invariant 11). A drive's own cloud sandbox is not personal hardware and
  // has nothing to do with that opt-in: gating it here made the founder's
  // ruling fail for exactly the case it exists for — a person whose own tier
  // cannot run a personal sandbox, but who can run code in a paid team drive,
  // got nothing, because the flag is off on every deployment.
  const localEnvsEnabled = isLocalEnvsEnabled();

  const [localRows, spriteCandidates] = await Promise.all([
    // LOCAL machines: the owner's own, only the ones they switched on, and only
    // while the deployment allows personal hardware at all. Not read otherwise.
    localEnvsEnabled ? store.listVisibleToGlobalAssistantByOwner(userId) : Promise.resolve([]),
    // CLOUD envs: CANDIDATES from the drives this person is actually in. A
    // drive relationship is not an entitlement (PR #2609), so every one of
    // these is still put to `canRunCode` below. Never gated on the flag.
    store.listSpriteEnvsInUserDrives(userId),
  ]);

  // The AUTHORITY for a cloud env, asked once per DISTINCT drive — several envs
  // in one drive are one question. `canRunCode`'s answer is used verbatim:
  // same kill switch, same payer tier, same drive access and `canEdit` the
  // person meets to run code there from any other surface. Founder ruling: if
  // the user can, their global assistant can — nothing more, nothing less.
  const decidedByDrive = new Map<string, boolean>();
  const cloud: Array<{ id: string; label: string; substrate: 'sprite' | 'local'; driveId: string }> = [];
  for (const env of spriteCandidates) {
    let allowed = decidedByDrive.get(env.driveId);
    if (allowed === undefined) {
      allowed = (await canRunCode({ actor, driveId: env.driveId, requestOrigin, agentPageId })).ok;
      decidedByDrive.set(env.driveId, allowed);
    }
    if (allowed) cloud.push({ id: env.id, label: env.name, substrate: env.substrate, driveId: env.driveId });
  }

  return [
    ...cloud,
    ...localRows.map(({ env, local }) => ({ id: env.id, label: local.label, substrate: env.substrate, driveId: env.driveId })),
  ];
}


/** Activity across every machine a user OWNS, newest first — the account page's read. */
export async function listOwnerActivity(input: { ownerId: string; limit?: number }): Promise<DriveEnvActivityDTO[]> {
  const rows = await (await getGrantAuditStore()).listForOwner({ ownerId: input.ownerId, limit: input.limit ?? GRANT_AUDIT_LIST_LIMIT });
  return rows.map(toDriveEnvActivityDTO);
}

/** The server-side grant audit (GA wave 3) — one store, built on first use, the seam route tests mock. */
export function getGrantAuditStore(): Promise<GrantAuditStore> {
  grantAuditStorePromise ??= createDbGrantAuditStore();
  return grantAuditStorePromise;
}

// ---------------------------------------------------------------------------
// Row-fact lookups (null-plumbing only)
// ---------------------------------------------------------------------------

/** The row, or null. Internal: every caller outside this module goes through `resolveEnvInDrive`, which additionally proves the env belongs to the drive in the path. */
async function findDriveEnvRecord(envId: string): Promise<DriveEnvRecord | null> {
  return (await getDriveEnvStore()).findById(envId);
}

/**
 * The drive's PAYER and their tier — its OWNER, with no fallback.
 *
 * No fallback is the whole content of this function. An env is drive-owned,
 * drive-shared and drive-billed, so a vanished drive has nobody to meter and
 * nobody to bill; falling back to the acting user would charge a member for a
 * machine the drive was going to pay for, and would fold this env's Sprite key
 * under a different tenant than the one it already provisioned under.
 */
export async function resolveDriveEnvPayer(driveId: string): Promise<DriveEnvPayer | null> {
  const drive = await db.query.drives.findFirst({ where: eq(drives.id, driveId), columns: { ownerId: true, orgId: true } });
  if (!drive) return null;
  const owner = await db.query.users.findFirst({
    where: eq(users.id, drive.ownerId),
    columns: { subscriptionTier: true },
  });
  // `payerId` is the Sprite TENANT (key folding), which stays the lead; the TIER an env's
  // eligibility and allowance follow is the org's for an org drive (WAL-9), whose pool pays.
  return { payerId: drive.ownerId, tier: computeTierForDrive(drive, toPersonalSubscriptionTier(owner?.subscriptionTier), await isOrgLapsedForDrive(drive)) };
}

// ---------------------------------------------------------------------------
// Entry wrappers — result unions, never throws, for the routes to map
// ---------------------------------------------------------------------------

/**
 * The env, IF it exists and genuinely belongs to the drive in the path.
 *
 * Returns null for both "no such env" and "wrong drive", deliberately: the
 * caller answers 404 either way, so the two are indistinguishable from outside.
 */
export async function resolveEnvInDrive(envId: string, driveId: string): Promise<DriveEnvRecord | null> {
  const env = await findDriveEnvRecord(envId);
  if (!env || env.driveId !== driveId) return null;
  return env;
}

// ---------------------------------------------------------------------------
// Local-env identity: this process's cryptographic primitives, injected into
// the pure gates. Built lazily and ONLY on a local-env path, because loading
// the server signing key throws when ENV_BRIDGE_SIGNING_KEY is unset (fail
// closed, invariant 3) — and a Sprite-only deployment must never trip on it.
// ---------------------------------------------------------------------------

let identityDeps: LocalEnvIdentityDeps | null = null;

function envBridgeIdentity(): LocalEnvIdentityDeps {
  if (identityDeps) return identityDeps;
  const signingKey = loadServerSigningKey();
  identityDeps = {
    random: (length) => new Uint8Array(randomBytes(length)),
    // SHA3-256, matching how tokens are hashed at rest (`secureCompare` / `hashToken`).
    hash: (bytes) => createHash('sha3-256').update(bytes).digest('hex'),
    fingerprint: (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    isEd25519PublicKey: (spki) => {
      try {
        return createPublicKey({ key: Buffer.from(spki), type: 'spki', format: 'der' }).asymmetricKeyType === 'ed25519';
      } catch {
        return false;
      }
    },
    verify: (message, signature, publicKey) => {
      try {
        return nodeVerify(null, message, createPublicKey({ key: Buffer.from(publicKey), type: 'spki', format: 'der' }), signature);
      } catch {
        return false;
      }
    },
    newEnrollmentId: () => `enr_${createId()}`,
    signingKey: { keyId: signingKey.keyId, publicKey: signingKey.publicKey },
  };
  return identityDeps;
}

async function localEnvIdentityServiceDeps(): Promise<LocalEnvIdentityServiceDeps> {
  const store = await getDriveEnvStore();
  return {
    store,
    now: () => new Date(),
    identity: envBridgeIdentity(),
    // The owner's passkeys, pinned by the machine at enrolment (hardening B,
    // leaf B1). Public keys only, straight from the passkey store — this is
    // the first time `passkeys.publicKey` leaves the server, and it is what
    // ends the machine having to take the server's word that a human clicked.
    ownerCredentials: {
      rpId: PASSKEY_CONFIG.rpId,
      origin: PASSKEY_CONFIG.origin,
      list: (ownerId) => listPasskeyPublicKeys(ownerId),
    },
    // The socket token is the machine OWNER's, bound to this env (resourceId)
    // and drive; the env-bridge socket route checks scope, resource and the
    // enrollment before accepting it. Type 'mcp' so no generic web route
    // (which validates `expectedType: 'user'`) will ever accept it.
    mintToken: (policy, machine) =>
      sessionService.createSession({
        // A machine's bridge credential: no person signed in for it (D-OW-45).
        authentication: MACHINE_CREDENTIAL_AUTHENTICATION,
        userId: machine.ownerId,
        type: policy.type,
        scopes: policy.scopes,
        expiresInMs: policy.ttlMs,
        resourceType: 'drive_env',
        resourceId: machine.envId,
        driveId: machine.driveId,
        createdByService: 'env-bridge',
      }),
    // The compensating revoke for a revocation that lands between the challenge
    // CAS and the mint (C4): the real session revoker, keyed by the raw token
    // the mint just returned.
    revokeToken: (token, machine) => sessionService.revokeSession(token, `env_bridge_${machine.reason}`),
  };
}

/** POL-10: the drive's org policies, read live (null = personal drive, unrestricted). */
const driveOrgPolicies = async (driveId: string) => (await getDrivePolicies(driveId))?.policies ?? null;

export async function createEnvInDrive(input: {
  driveId: string;
  name: string;
  createdBy: string;
  /** Present for a LOCAL env: the machine label, its owner (the creating user) and the explicit server policy. */
  local?: { label: string; ownerId: string; serverPolicy: DriveEnvServerPolicy };
}): Promise<CreateDriveEnvResult> {
  const store = await getDriveEnvStore();
  return createDriveEnv({
    driveId: input.driveId,
    name: input.name,
    createdBy: input.createdBy,
    local: input.local,
    deps: {
      store,
      resolvePayer: resolveDriveEnvPayer,
      getDriveOrgPolicies: driveOrgPolicies,
      now: () => new Date(),
      identity: input.local ? envBridgeIdentity() : undefined,
      // [D-OW-28] A member at their cap of the org's credits cannot add a billable env.
      admitCreator: admitDriveComputeCreator,
    },
  });
}

/**
 * The owner's Home env in their Home drive, minted on first use (no Sprite —
 * envs provision lazily). Outside the env cap and the tier allowance by design;
 * the org's persistent-environments switch still applies. See `ensureHomeDriveEnv`.
 */
export async function ensureHomeEnvInDrive(input: { homeDriveId: string; ownerId: string }): Promise<EnsureHomeDriveEnvResult> {
  const store = await getDriveEnvStore();
  return ensureHomeDriveEnv({
    homeDriveId: input.homeDriveId,
    ownerId: input.ownerId,
    deps: { store, getDriveOrgPolicies: driveOrgPolicies, now: () => new Date() },
  });
}

/**
 * A fresh one-time code for a local env whose machine has not enrolled (M3).
 * Same identity primitives as the create path; the store's compare-and-set on
 * `enrolledAt IS NULL AND revokedAt IS NULL` is what makes it safe.
 */
export async function reissueEnvEnrollmentCode(input: { envId: string }): Promise<ReissueLocalEnvEnrollmentCodeResult> {
  const store = await getDriveEnvStore();
  return reissueLocalEnvEnrollmentCode({ envId: input.envId, deps: { store, now: () => new Date(), identity: envBridgeIdentity() } });
}

export async function enrollLocalEnv(input: { enrollmentId: string; code: unknown; machinePublicKey: unknown }): Promise<EnrollLocalDriveEnvResult> {
  const deps = await localEnvIdentityServiceDeps();
  return enrollLocalDriveEnv({ enrollmentId: input.enrollmentId, code: input.code, machinePublicKey: input.machinePublicKey, deps });
}

export async function issueEnvChallenge(input: { enrollmentId: string }): Promise<IssueLocalEnvChallengeResult> {
  const deps = await localEnvIdentityServiceDeps();
  return issueLocalEnvChallenge({ enrollmentId: input.enrollmentId, deps });
}

export async function redeemEnvChallenge(input: { enrollmentId: string; response: unknown }): Promise<RedeemLocalEnvChallengeResult> {
  const deps = await localEnvIdentityServiceDeps();
  return redeemLocalEnvChallenge({ enrollmentId: input.enrollmentId, response: input.response, deps });
}

export async function listEnvsInDrive(driveId: string): Promise<DriveEnvDTO[]> {
  const [store, liveConnection] = await Promise.all([getDriveEnvStore(), liveConnectionReader()]);
  // `liveConnection` is THIS replica's bridge-socket registry (t07): a socket
  // held here wins; otherwise a local env's status derives from its heartbeat
  // (`deriveLocalEnvStatus`), which whichever replica holds the socket writes.
  return listDriveEnvs({ driveId, deps: { store, now: () => new Date(), liveConnection } });
}

/**
 * ONE env as a DTO, with a local env's facts joined the way the listing joins
 * them (sibling row + this replica's socket registry). `toDriveEnvDTO` throws
 * for a local row without its facts, deliberately, so every single-row answer
 * goes through here rather than calling it bare.
 */
export async function readEnvDTO(env: DriveEnvRecord): Promise<DriveEnvDTO> {
  if (env.substrate !== 'local') return toDriveEnvDTO(env);
  const [store, liveConnection] = await Promise.all([getDriveEnvStore(), liveConnectionReader()]);
  const sibling = await store.findLocalByEnvId(env.id);
  return toDriveEnvDTO(env, localFactsFor(env, sibling ?? undefined, liveConnection(env.id), Date.now()));
}

/**
 * What a SESSION bound to `envId` runs on, as the sandbox tools describe it —
 * name, substrate and (local only) the machine's label. `null` when the env row
 * is gone. A pure description: no access is decided here, because the session
 * row's binding already was (`decideBind` at spawn).
 */
export async function findSessionEnvironmentFacts(envId: string): Promise<SessionEnvironment | null> {
  const store = await getDriveEnvStore();
  const env = await store.findById(envId);
  if (!env) return null;
  if (env.substrate !== 'local') return { envId: env.id, name: env.name, substrate: 'sprite', machineLabel: null };
  const sibling = await store.findLocalByEnvId(env.id);
  return { envId: env.id, name: env.name, substrate: 'local', machineLabel: sibling?.label ?? null };
}

export async function renameEnv(input: { envId: string; name: string }): Promise<RenameDriveEnvResult> {
  const store = await getDriveEnvStore();
  return renameDriveEnv({ envId: input.envId, name: input.name, deps: { store, now: () => new Date() } });
}

/** Owner-only ([D-6]): the service compares `requesterId` against the ROW's owner; no drive role is consulted. */
export async function setEnvServerPolicy(input: { envId: string; requesterId: string; serverPolicy: DriveEnvServerPolicy }): Promise<SetLocalEnvServerPolicyResult> {
  const store = await getDriveEnvStore();
  return setLocalEnvServerPolicy({ envId: input.envId, requesterId: input.requesterId, serverPolicy: input.serverPolicy, deps: { store, now: () => new Date() } });
}

/**
 * STOP / RESUME (GA wave 3): owner-only through the service's CAS; on a
 * successful Stop, the requests in flight on THIS replica fail typed `paused`
 * at once (other replicas learn it on their next persisted heartbeat, see the
 * socket route). Resume needs no client action — the next grant simply signs.
 */
export type SetEnvPausedResult = SetLocalEnvPausedResult | { ok: true; paused: true; machine: PauseNotifyOutcome };

export async function setEnvPaused(input: { envId: string; requesterId: string; paused: boolean }): Promise<SetEnvPausedResult> {
  const store = await getDriveEnvStore();
  const result = await setLocalEnvPaused({ envId: input.envId, requesterId: input.requesterId, paused: input.paused, deps: { store, now: () => new Date() } });
  if (!result.ok || !result.paused) return result;
  // In flight on THIS replica: fail now. Running on the MACHINE: the signed
  // pause goes over the socket if this replica holds it; otherwise the holder
  // sends it on its next heartbeat and this answers `no_live_socket`.
  const [{ getEnvBridgeClient }, { pauseLocalEnvMachine }] = await Promise.all([import('@/lib/env-bridge/bridge-client'), import('@/lib/env-bridge/pause')]);
  getEnvBridgeClient().pauseEnv(input.envId);
  const delivered = await pauseLocalEnvMachine({ envId: input.envId });
  return { ok: true, paused: true, machine: delivered.ok ? delivered.machine : { kind: 'no_live_socket' } };
}

/**
 * Turn an environment's visibility to the GLOBAL ASSISTANT on or off — the
 * account settings toggle and the drive settings toggle both land here. Null
 * plumbing only: the owner-only decision is the store's compare-and-set.
 */
export async function setEnvGlobalAssistantVisibility(input: { envId: string; requesterId: string; visible: boolean }): Promise<SetGlobalAssistantVisibilityResult> {
  const store = await getDriveEnvStore();
  return setGlobalAssistantVisibility({ envId: input.envId, requesterId: input.requesterId, visible: input.visible, deps: { store, now: () => new Date() } });
}

/**
 * Revoke a LOCAL env's machine (Codex C4, all three legs) — the button the M1
 * exit gate presses through DELETE. Re-exported from the env-bridge adapter so
 * the route has one seam to mock.
 */
export async function revokeEnv(input: { envId: string; reason: string }): Promise<RevokeLocalDriveEnvResult> {
  const { revokeLocalEnv } = await import('@/lib/env-bridge/revoke');
  return revokeLocalEnv(input);
}

export async function deleteEnv(input: { envId: string; force: boolean; beforeDelete?: () => Promise<void> }): Promise<DeleteDriveEnvResult> {
  const [store, host] = await Promise.all([getDriveEnvStore(), getSandboxHost()]);
  return deleteDriveEnv({ envId: input.envId, force: input.force, beforeDelete: input.beforeDelete, deps: { store, host, now: () => new Date() } });
}

/**
 * Provision the ENVIRONMENT a session runs inside — the binding
 * `ensureAgentSessionSandbox` routes to when a session carries `envId`.
 *
 * Every decision it makes is `ensureDriveEnvSandbox`'s (in `@pagespace/lib`,
 * shared with the realtime tier so the two processes cannot fold a Sprite key
 * differently); what lives here is this process's store, its Sprites host and
 * its payer lookup.
 */
export async function ensureEnvSandboxForSession(input: {
  envId: string;
  intent: SpriteHolderProvisionIntent;
  requester: AccessActor;
}): Promise<EnsureSpriteHolderSandboxResult> {
  const [store, host, liveConnection] = await Promise.all([getDriveEnvStore(), getSandboxHost(), liveConnectionReader()]);
  return ensureDriveEnvSandbox({
    envId: input.envId,
    intent: input.intent,
    requester: input.requester,
    deps: {
      store,
      host,
      resolvePayer: resolveDriveEnvPayer,
      getDriveOrgPolicies: driveOrgPolicies,
      liveConnection,
      resolveLocalHost: localHostResolver,
    },
  });
}

/**
 * The LOCAL-env `SandboxHost` factory this process hands the provisioner
 * (t09). Loaded lazily, for the same reason `liveConnectionReader` is: the
 * registry builds its logger at import and many suites stub the logging
 * module.
 *
 * NO grant principal, deliberately. A provision is a BIND — it asks whether
 * the machine is connected and nothing else, and it has no conversation to
 * name. So it gets the connectivity-only transport, whose `sendGrant` refuses
 * rather than signing under an invented identity: if some future edit tries to
 * run a command from the provisioning path, it fails loudly instead of
 * attributing the command to a principal nobody authorized. Grants are sent
 * from the tool path, through a transport built for the acting principal.
 */
async function localHostResolver({ envId }: { envId: string }) {
  const { resolveSandboxHost } = await import('@/lib/agent-workspaces/sandbox-host-registry');
  return resolveSandboxHost({ kind: 'local', envId });
}

/**
 * The server-side bind gate for a LOCAL env at session SPAWN (C1) — the same
 * assembly (`gateLocalEnvForRequester`) the provisioner runs on every ensure,
 * so a spawn and an ensure can never answer differently. A vanished env is
 * `revoked` here: the spawn service has already proven the env exists and
 * belongs to the drive, so this only ever sees a row that disappeared between
 * the two reads.
 */
export async function gateLocalEnvBind(input: { envId: string; requester: AccessActor }): Promise<LocalEnvGateVerdict> {
  const [store, liveConnection] = await Promise.all([getDriveEnvStore(), liveConnectionReader()]);
  const row = await store.findById(input.envId);
  if (!row) return { ok: false, refusal: 'revoked' };
  return gateLocalEnvForRequester({ row, requester: input.requester, deps: { store, resolvePayer: resolveDriveEnvPayer, liveConnection } });
}

/**
 * May `requester` use a shell that already exists on this env — type into it,
 * read it, close it? For a LOCAL env, the same `gateLocalEnvForRequester` a
 * bind runs ([D-6] owner-only, revoked, the flag, the code-execution tier,
 * server ops) MINUS liveness: whether the machine is connected decides whether
 * a terminal can open, not who may read the history of one. Any other
 * substrate is decided by session access alone, so it answers allowed.
 */
export async function localEnvShellAccess(input: { envId: string; requester: AccessActor }): Promise<{ allowed: true } | { allowed: false; refusal: string }> {
  const store = await getDriveEnvStore();
  const row = await store.findById(input.envId);
  if (!row) return { allowed: false, refusal: 'revoked' };
  if (row.substrate !== 'local') return { allowed: true };
  const gate = await gateLocalEnvForRequester({ row, requester: input.requester, deps: { store, resolvePayer: resolveDriveEnvPayer, liveConnection: () => 'connected' } });
  return gate.ok ? { allowed: true } : { allowed: false, refusal: gate.refusal };
}

/**
 * Rebuild an env's machine — teardown, then the ONE provisioning core, bound to
 * the ENV's flavor of each seam.
 *
 * `requester` is who this provision authorizes as; `ensureDriveEnvSandbox`
 * holds the seams themselves (which keyspace the Sprite name folds in, who may
 * run code here, what a refusal is called), because a session's ensure needs
 * exactly the same ones.
 */
export async function rebuildEnv(input: { envId: string; requester: AccessActor }): Promise<RebuildDriveEnvResult> {
  // No `resolveLocalHost` on this path, and that is not an omission:
  // `rebuildDriveEnv` refuses a local env with `substrate_unsupported` before
  // it ever reaches the provisioner (rebuild is destroy-and-re-mint, and a
  // local env has no Sprite to destroy).
  const [store, host, liveConnection] = await Promise.all([getDriveEnvStore(), getSandboxHost(), liveConnectionReader()]);
  return rebuildDriveEnv({
    envId: input.envId,
    deps: {
      store,
      host,
      now: () => new Date(),
      admitOrgActive: admitDriveOrgActive,
      ensureSandbox: async (row) =>
        ensureDriveEnvSandbox({
          envId: row.id,
          // `ensure`, not `reprovision`: the teardown already happened and was
          // confirmed, so the row reads as machineless and the core takes its
          // `create` arm — through the same CAS every other provisioner runs.
          intent: 'ensure',
          requester: input.requester,
          deps: { store, host, resolvePayer: resolveDriveEnvPayer, getDriveOrgPolicies: driveOrgPolicies, liveConnection },
        }),
    },
  });
}
