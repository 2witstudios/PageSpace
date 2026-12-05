/**
 * Drive environments: create / list / rename / delete / rebuild (IO, dependency-injected).
 *
 * The lifecycle orchestration around `drive_envs`, split from the store
 * (`drive-envs-store.ts`) and from Sprite provisioning
 * (`agent-workspace-sprite.ts`) because the three answer different questions:
 * this module is about the ENV — does it exist, may it be created, what does a
 * client see, what has to die before its row may go — while those are about the
 * table and the VM.
 *
 * **This module owns two decisions and delegates the rest.** Whether a delete
 * may proceed is `planEnvDelete`'s (pure); whether a Sprite must be created,
 * resumed or killed is `planSpriteHolderLifecycle`'s (pure, and shared with
 * sessions — an env is a Sprite HOLDER, not a second kind of provisioner). What
 * is left here is executing those verdicts in the right order against IO that
 * can crash between any two steps.
 *
 * **`rebuildDriveEnv` is the ONLY verb that replaces an env's Sprite**, and that
 * exclusivity is the point rather than a convention. A Sprite name is
 * deterministic in the env's id, and `SandboxHost.provision` auto-resumes "same
 * name, same filesystem" — which is exactly what makes an env persistent, and
 * exactly why re-provisioning WITHOUT a confirmed kill first would hand back the
 * same disk while telling the user it was rebuilt. So rebuild is teardown ⇒
 * ensure, in that order, under the SAME envId: same address, same name, fresh
 * filesystem. Nothing else in the system is allowed to swap an env's machine,
 * because an env's whole contract with its users is that the files stay put.
 */

import { loggers } from '../../logging/logger-config';
import type { SandboxHost } from '../sandbox/sandbox-host';
import { SandboxSpriteReplacedError } from '../sandbox/sandbox-host';
import {
  planSpriteHolderLifecycle,
  type SpriteHolderLifecycleRow,
} from '../../agent-workspaces/plan-workspace-lifecycle';
import { planEnvDelete } from '../../drive-envs/plan-env-delete';
import type { DriveEnvDTO, DriveEnvSpriteStatus, DriveEnvLocalStatus, DriveEnvServerPolicy, DriveEnvServerPolicyDTO } from '../../drive-envs/env-contract';
import { parseServerPolicy } from '../../env-bridge/policy-types';
import { accessLevelOps, type AccessLevel } from '../../env-bridge/access-level';
import type { DriveEnvAgentException } from '@pagespace/db/schema/drive-env-local';
import {
  checkDriveEnvAllowance,
  getDriveEnvLimit,
  type DriveEnvAllowanceDenialReason,
} from '../sandbox/quota';
import type { SubscriptionTier } from '../subscription-utils';
import type { EnsureSpriteHolderSandboxResult } from '../agent-workspaces/agent-workspace-sprite';
import type { DesktopEnrollment, DriveEnvRecord, DriveEnvStore, DriveEnvLocalRecord } from './drive-envs-store';
import { issueEnrollmentCode, verifyEnrollmentCode, type RandomBytes, type EnrollmentCodeDenyReason } from '../../env-bridge/enrollment';
import { issueChallenge, verifyChallengeResponse, type ChallengeDenyReason } from '../../env-bridge/challenge';
import { decodeBase64, type Ed25519Verify, type HashBytes } from '../../env-bridge/grant';
import { getEnvBridgeTokenPolicy, type EnvBridgeTokenPolicy } from '../../auth/token-lifecycle-policy';
import type { OrgPolicies } from '../../organizations/policies-core';
import { environmentsDecision } from '../../organizations/org-action-decisions';

/**
 * Row → `DriveEnvStatus`, as a pure function (the ONE place the mapping exists)
 * — the env twin of `deriveSandboxStatus`.
 *
 * Two columns, checked in this order:
 *
 *  - `spriteTornDownAt` FIRST, because a torn-down env KEEPS the `sandboxId` of
 *    the Sprite it used to own (that pointer is what a reclaim needs), so
 *    testing for a sandbox first would report a destroyed VM as running. This is
 *    the same trap `workspace-status.ts` documents, and it bites identically here.
 *  - `sandboxId` — a Sprite is linked, INCLUDING a hibernating one. Idle Sprites
 *    hibernate and wake on demand, which is invisible to the user, so it is not
 *    a status of its own.
 *
 * There is no `endedAt` to consult, and no `'ended'` to return: an env is never
 * ended, only deleted. A row that still exists is an environment that still
 * exists, whether or not it currently has a machine.
 */
export interface DriveEnvStatusColumns {
  sandboxId: string | null;
  spriteTornDownAt: Date | null;
}

export function deriveDriveEnvStatus(row: DriveEnvStatusColumns): DriveEnvSpriteStatus {
  if (row.spriteTornDownAt !== null) return 'stopped';
  if (row.sandboxId !== null) return 'running';
  return 'none';
}

/**
 * Project a stored row onto the wire DTO (pure).
 *
 * `Date` never crosses the boundary (ISO-8601 strings only), and no Sprite
 * pointer, egress token or storage measurement is projected at all — see
 * `env-contract.ts` for why the DTO is deliberately narrow.
 */
/**
 * The facts only a LOCAL env has, read from `drive_env_local` and the live
 * bridge-socket registry by the caller. A Sprite row never needs them (and
 * ignores them if given); a local row cannot be projected without them.
 */
export interface LocalEnvFacts {
  /** Human name of the machine (`drive_env_local.label`). */
  label: string;
  /** Derived from `lastSeenAt` + the socket registry — never stored. */
  status: DriveEnvLocalStatus;
  /** `drive_env_local.enrolledAt IS NOT NULL` — a machine has pinned its key. */
  enrolled: boolean;
  /** The row's server policy through the strict parser; deny-all when the row's value is refused or the row is gone. */
  serverPolicy: DriveEnvServerPolicyDTO;
  /** `drive_env_local.ownerId` — who may drive it ([D-6]); `null` for a dead row (owner erased). */
  ownerId: string | null;
  /** What the machine advertised in its last hello; `null` before the first. */
  capabilities: { shell: boolean; pty: boolean; fs: boolean; checkpoint: boolean } | null;
  /** Stop (GA wave 3): `pausedAt IS NOT NULL` — the owner paused its grants. */
  paused: boolean;
  /**
   * LEN-7: the computer's access level — Files only, Ask me or Full access.
   * `null` only for a computer paired before access levels existed whose owner
   * has not chosen one yet.
   */
  accessLevel: AccessLevel | null;
  /** LEN-8: the level the machine reported it effectively applies (its policy file can only lower it); `null` until its first signed ack. */
  effectiveAccessLevel: AccessLevel | null;
  /** LEN-13: per-agent exceptions — No access, or Ask me on a Full access computer. Empty by default. */
  agentExceptions: readonly DriveEnvAgentException[];
}

/** What a missing or unparseable stored policy projects as: the column's own backstop. */
export const DENY_ALL_SERVER_POLICY: DriveEnvServerPolicyDTO = { ops: [], checkpoint: false };

function toServerPolicyDto(parsed: ReturnType<typeof parseServerPolicy>): DriveEnvServerPolicyDTO {
  return parsed === null ? DENY_ALL_SERVER_POLICY : { ops: [...parsed.ops], checkpoint: parsed.checkpoint };
}

export function toDriveEnvDTO(row: DriveEnvRecord, local?: LocalEnvFacts): DriveEnvDTO {
  const base = {
    id: row.id,
    driveId: row.driveId,
    name: row.name,
    visibleToGlobalAssistant: row.visibleToGlobalAssistant,
    isHome: row.isHome,
    createdAt: row.createdAt.toISOString(),
  };
  if (row.substrate === 'local') {
    // Fail LOUD rather than invent a label or a status: a local DTO without its
    // facts would be a lie on the sidebar, and this branch is unreachable until
    // the enrollment path that creates local rows also supplies them.
    if (local === undefined) {
      throw new Error(`drive env ${row.id} is local but no drive_env_local facts were supplied to toDriveEnvDTO`);
    }
    return { ...base, substrate: 'local', status: local.status, label: local.label, enrolled: local.enrolled, serverPolicy: local.serverPolicy, ownerId: local.ownerId, capabilities: local.capabilities, paused: local.paused, accessLevel: local.accessLevel, effectiveAccessLevel: local.effectiveAccessLevel, agentExceptions: local.agentExceptions.map((exception) => ({ ...exception })) };
  }
  return { ...base, substrate: 'sprite', status: deriveDriveEnvStatus(row) };
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

/**
 * The primitives the local-environment identity flow needs, injected so the
 * service stays as testable as the pure gates it composes (`env-bridge/`).
 */
export interface LocalEnvIdentityDeps {
  random: RandomBytes;
  /** Hash for the one-time code (SHA3-256 in production, matching `secureCompare` / tokens at rest). */
  hash: HashBytes;
  /** Fingerprint of a machine public key (SPKI bytes → `sha256:<hex>`). */
  fingerprint: HashBytes;
  /** Is this SPKI DER a usable Ed25519 public key? */
  isEd25519PublicKey: (spki: Uint8Array) => boolean;
  verify: Ed25519Verify;
  newEnrollmentId: () => string;
  /** The server signing key the daemon will pin — its id and PUBLIC half only. */
  signingKey: { keyId: string; publicKey: Uint8Array };
}

export interface CreateDriveEnvDeps {
  store: Pick<DriveEnvStore, 'createIfUnderLimit' | 'countEnvsOwnedBy'>;
  /**
   * The drive's PAYER and their tier — the drive's OWNER, with no fallback.
   * `null` means the drive is gone, which fails the create closed rather than
   * metering the request against anybody else.
   */
  resolvePayer: (driveId: string) => Promise<{ payerId: string; tier: SubscriptionTier } | null>;
  now: () => Date;
  /** POL-10: the drive's org policies, read live; null when the drive has no org (unrestricted). Required, never defaulted: the org's switch must not be skippable. */
  getDriveOrgPolicies: (driveId: string) => Promise<OrgPolicies | null>;
  /** Required only for a LOCAL create (the one-time code needs randomness and a hash). */
  identity?: Pick<LocalEnvIdentityDeps, 'random' | 'hash' | 'newEnrollmentId'>;
  /**
   * [D-OW-28] Whether the creating member may add a billable env: its compute counts against their
   * per-member cap on an org drive, so a member at their cap is refused (compute-gate
   * `admitDriveComputeCreator`). Required, never defaulted: the cap must not be skippable. Not
   * asked for a LOCAL env (it runs on the member's own machine) or a create with no creator.
   */
  admitCreator: (input: { driveId: string; userId: string }) => Promise<{ allowed: true } | { allowed: false; code?: 'org_lapsed' | 'org_member_cap_reached'; message: string }>;
}

/** What a local create hands back ONCE: the code is shown to the user and never stored. */
export interface LocalEnvEnrollmentIssue {
  enrollmentId: string;
  code: string;
  expiresAt: Date;
}

export type CreateDriveEnvResult =
  | { ok: true; env: DriveEnvRecord; enrollment?: LocalEnvEnrollmentIssue }
  /** The drive does not exist (so there is no payer to meter, and no drive to own the env). */
  | { ok: false; reason: 'drive_not_found' }
  /** `(driveId, name)` is taken — the database refused, which is how concurrent creates are resolved. */
  | { ok: false; reason: 'name_taken' }
  /** POL-10: the drive's organization does not allow persistent environments. */
  | { ok: false; reason: 'org_policy'; message: string }
  /** The payer's tier forbids environments, or they are at their ceiling. `limit` is the ceiling that applied. */
  | { ok: false; reason: 'quota_exceeded'; denial: DriveEnvAllowanceDenialReason; limit: number }
  /** [D-OW-28] The creating member is at their cap of the org's credits. Nothing was created. */
  | { ok: false; reason: 'member_cap_reached'; message: string }
  /** SEAT-9: the drive's org is lapsed — it creates no new environment until it reactivates. */
  | { ok: false; reason: 'org_lapsed'; message: string };

/**
 * Create an environment: mint the row.
 *
 * Does NOT touch a Sprite — envs provision lazily, on the first session that
 * runs inside one — so creating an env is instant, and an env that nobody has
 * opened yet costs storage for nothing.
 *
 * **The quota is called HERE, not injected**, and that is deliberate. The row is
 * the billed persistence unit, so this function is the one moment the commitment
 * is made; a `checkQuota` dependency would be a gate a future caller could
 * supply as `async () => ({ allowed: true })` without any reviewer noticing.
 * What IS injected is the payer lookup, which is genuinely per-deployment IO.
 *
 * **The ceiling is enforced TWICE, and the second one is the real one.** The
 * allowance check below is an advisory pre-check: it reads a count and produces
 * the right denial vocabulary (`tier_ineligible` vs `env_limit_reached`) without
 * a write. It is also racy on its own — two admins creating differently-named
 * envs for one payer at the ceiling both read "under", and `(driveId, name)`
 * uniqueness does not serialize different names. So the count-and-insert is
 * repeated inside `createIfUnderLimit` under a per-payer advisory lock, which is
 * what actually holds the line. This is the same two-layer shape the session
 * spawn ceiling uses (an advisory pre-check at the route, a structural
 * count-and-insert in the store), for the same reason: the pre-check exists to
 * give a good answer, the structural check exists to be correct.
 */
export async function createDriveEnv({
  driveId,
  name,
  createdBy,
  local,
  deps,
}: {
  driveId: string;
  /** Already validated and trimmed by `driveEnvNameSchema` at the boundary. */
  name: string;
  /** AUDIT ONLY: who asked. Never consulted for permission, payment or lifecycle. */
  createdBy: string | null;
  /**
   * Present for a LOCAL env: the machine's human label, its OWNER (the
   * enrolling user — the one `bindPolicy = 'owner'` keys on) and the explicit
   * SERVER POLICY the owner chose (GA wave 1: what PageSpace may ask this
   * machine to do; the column default is a backstop, never a path).
   * `accessLevel` (LEN-7) is the one knob that policy is derived from — the
   * caller passes both and a test pins that they agree — and
   * `visibleToGlobalAssistant` (LEN-12) whether the owner's assistants may
   * see the computer from the start (they may, by default).
   * The env row and its `drive_env_local` sibling are minted in ONE store
   * step, with a one-time enrollment code whose hash is stored and whose value
   * is returned once — the policy lands in that same transaction.
   */
  local?: { label: string; ownerId: string; serverPolicy: DriveEnvServerPolicy; accessLevel?: AccessLevel; visibleToGlobalAssistant?: boolean; desktop?: DesktopEnrollment };
  deps: CreateDriveEnvDeps;
}): Promise<CreateDriveEnvResult> {
  if (local && !local.desktop && !deps.identity) throw new Error('createDriveEnv: a local env needs identity deps (random, hash, newEnrollmentId)');
  const payer = await deps.resolvePayer(driveId);
  if (!payer) return { ok: false, reason: 'drive_not_found' };

  const policy = environmentsDecision(await deps.getDriveOrgPolicies(driveId));
  if (!policy.ok) return { ok: false, reason: 'org_policy', message: policy.message };

  if (!local && createdBy) {
    const admitted = await deps.admitCreator({ driveId, userId: createdBy });
    if (!admitted.allowed) {
      return { ok: false, reason: admitted.code === 'org_lapsed' ? 'org_lapsed' : 'member_cap_reached', message: admitted.message };
    }
  }

  const allowance = await checkDriveEnvAllowance({
    payerId: payer.payerId,
    tier: payer.tier,
    countEnvsOwnedBy: (payerId) => deps.store.countEnvsOwnedBy(payerId),
  });
  if (!allowance.allowed) {
    return { ok: false, reason: 'quota_exceeded', denial: allowance.reason, limit: allowance.limit };
  }

  const now = deps.now();
  const issued =
    local && !local.desktop && deps.identity
      ? { ...issueEnrollmentCode({ random: deps.identity.random, hash: deps.identity.hash, now: now.getTime() }), enrollmentId: deps.identity.newEnrollmentId() }
      : null;

  const created = await deps.store.createIfUnderLimit({
    driveId,
    name,
    createdBy,
    now,
    payerId: payer.payerId,
    maxEnvs: getDriveEnvLimit(payer.tier),
    local: local && {
      ownerId: local.ownerId,
      label: local.label,
      enrollmentId: local.desktop?.enrollmentId ?? issued!.enrollmentId,
      enrollmentCodeHash: issued?.codeHash ?? null,
      enrollmentCodeExpiresAt: issued ? new Date(issued.exp) : null,
      serverPolicy: local.serverPolicy,
      ...(local.accessLevel !== undefined && { accessLevel: local.accessLevel }),
      ...(local.visibleToGlobalAssistant !== undefined && { visibleToGlobalAssistant: local.visibleToGlobalAssistant }),
      desktop: local.desktop,
    },
  });
  if (!created.ok) {
    if (created.reason === 'name_taken') return { ok: false, reason: 'name_taken' };
    // Lost the structural race the pre-check above could not see. Reported as
    // the SAME refusal the pre-check would have produced, because it is the
    // same fact — the payer is at their ceiling — learned a moment later.
    return {
      ok: false,
      reason: 'quota_exceeded',
      denial: 'env_limit_reached',
      limit: getDriveEnvLimit(payer.tier),
    };
  }
  if (!issued) return { ok: true, env: created.env };
  return { ok: true, env: created.env, enrollment: { enrollmentId: issued.enrollmentId, code: issued.code, expiresAt: new Date(issued.exp) } };
}

// ---------------------------------------------------------------------------
// Home: the owner's default env
// ---------------------------------------------------------------------------

export interface EnsureHomeDriveEnvDeps {
  store: Pick<DriveEnvStore, 'ensureHomeEnv'>;
  /** POL-10: the Home drive's org policies; null when it has no org. Required, never defaulted — same as `createDriveEnv`. */
  getDriveOrgPolicies: (driveId: string) => Promise<OrgPolicies | null>;
  now: () => Date;
}

export type EnsureHomeDriveEnvResult =
  | { ok: true; env: DriveEnvRecord }
  /** POL-10: the drive's organization does not allow persistent environments. Nothing was minted. */
  | { ok: false; reason: 'org_policy'; message: string };

/**
 * The owner's Home env — the ONE machine their auto-created sessions (the
 * Global Assistant's, Imago's) run in, so a user returns to one sandbox instead
 * of minting a fresh Sprite per conversation. Minted on first use, in their
 * Home drive, and returned as-is every time after.
 *
 * **What is deliberately NOT checked, and why.** `createDriveEnv` meters the
 * payer's tier and env ceiling; this does not. Home is not an env anyone made
 * on purpose — it REPLACES the ephemeral per-conversation Sprite every user
 * already got — so the ceiling would either refuse a free-tier user the one
 * sandbox they have today, or cost a paying user one of their deliberate envs.
 * The store excludes Home from the ceiling's count for the same reason.
 * Whether the payer may actually RUN code in it is still decided where it
 * always is: at provision, by `canRunCode`'s tier gate.
 *
 * **What is kept.** The org's "persistent environments" switch: an org that
 * turned envs off has said its members' work must not outlive a session, and
 * a Home env is exactly such a machine. The caller falls back to an ephemeral
 * session, as it would have before Home existed.
 *
 * No Sprite is touched — envs provision lazily, on the first session ensure.
 */
export async function ensureHomeDriveEnv({
  homeDriveId,
  ownerId,
  deps,
}: {
  /** The owner's HOME drive (`provisionHomeDriveIfNeeded`). */
  homeDriveId: string;
  /** The Home drive's owner: recorded as creator and as the env's cost owner. */
  ownerId: string;
  deps: EnsureHomeDriveEnvDeps;
}): Promise<EnsureHomeDriveEnvResult> {
  const policy = environmentsDecision(await deps.getDriveOrgPolicies(homeDriveId));
  if (!policy.ok) return { ok: false, reason: 'org_policy', message: policy.message };
  const env = await deps.store.ensureHomeEnv({ driveId: homeDriveId, createdBy: ownerId, now: deps.now() });
  return { ok: true, env };
}

// ---------------------------------------------------------------------------
// Local env identity: re-issue the code → enroll → challenge → redeem
// ---------------------------------------------------------------------------

export interface ReissueLocalEnvEnrollmentCodeDeps {
  store: Pick<DriveEnvStore, 'findLocalByEnvId' | 'reissueEnrollmentCode'>;
  now: () => Date;
  identity: Pick<LocalEnvIdentityDeps, 'random' | 'hash'>;
}

export type ReissueLocalEnvEnrollmentCodeResult =
  | { ok: true; enrollment: LocalEnvEnrollmentIssue }
  /** No `drive_env_local` row: a Sprite env, an unknown id, or a local env whose owner was erased. */
  | { ok: false; reason: 'not_found' }
  /** A machine already pinned its key. Re-opening it to a second key would be a takeover, so this is final. */
  | { ok: false; reason: 'already_enrolled' }
  | { ok: false; reason: 'revoked' };

/**
 * A fresh one-time enrollment code for a local env whose machine has NOT
 * enrolled yet (Local Environments epic, M3).
 *
 * The code hash is written at creation and the code shown once; a closed
 * dialog, a lost clipboard or the ten-minute expiry used to leave the env
 * permanently unenrollable. This replaces the hash and expiry (and clears any
 * used stamp) under the SAME issuance the create path uses — the enrollment id
 * is untouched, so the daemon's `enroll <enrollmentId> <code>` shape is the
 * same command with a new code.
 *
 * **The security claim is the store's compare-and-set**, not the pre-read:
 * `enrolledAt IS NULL AND revokedAt IS NULL` is the predicate of the UPDATE,
 * so a machine that enrols between this read and this write wins, and no
 * second key can ever be admitted to an enrolled env. The pre-read only
 * chooses the honest typed answer without a write; a lost CAS re-reads and
 * answers from the row as it now is, never with a code it did not store.
 */
export async function reissueLocalEnvEnrollmentCode({
  envId,
  deps,
}: {
  envId: string;
  deps: ReissueLocalEnvEnrollmentCodeDeps;
}): Promise<ReissueLocalEnvEnrollmentCodeResult> {
  const refusalFor = (row: DriveEnvLocalRecord | null): ReissueLocalEnvEnrollmentCodeResult => {
    if (!row) return { ok: false, reason: 'not_found' };
    if (row.revokedAt !== null) return { ok: false, reason: 'revoked' };
    return { ok: false, reason: 'already_enrolled' };
  };
  const row = await deps.store.findLocalByEnvId(envId);
  if (!row || row.revokedAt !== null || row.enrolledAt !== null) return refusalFor(row);

  const now = deps.now();
  const issued = issueEnrollmentCode({ random: deps.identity.random, hash: deps.identity.hash, now: now.getTime() });
  const expiresAt = new Date(issued.exp);
  const stored = await deps.store.reissueEnrollmentCode({ envId, enrollmentCodeHash: issued.codeHash, enrollmentCodeExpiresAt: expiresAt, now });
  if (!stored) return refusalFor(await deps.store.findLocalByEnvId(envId));
  return { ok: true, enrollment: { enrollmentId: row.enrollmentId, code: issued.code, expiresAt } };
}

export interface LocalEnvIdentityServiceDeps {
  store: Pick<DriveEnvStore, 'findLocalByEnrollmentId' | 'pinMachineKey' | 'setChallenge' | 'consumeChallenge'>;
  now: () => Date;
  identity: LocalEnvIdentityDeps;
  /**
   * Mint the socket token for a proven machine. The policy is the whole
   * contract; the row facts say WHOSE token it is (the machine's owner) and
   * which drive it serves. The store of tokens is the caller's.
   */
  mintToken: (policy: EnvBridgeTokenPolicy, machine: { envId: string; driveId: string; ownerId: string; enrollmentId: string }) => Promise<string>;
  /**
   * Revoke a token this flow minted moments ago — the compensating write for
   * a revocation that landed between the challenge CAS and the mint (Codex
   * C4). Wired to the real session revoker; a fake records the call.
   */
  revokeToken: (token: string, machine: { envId: string; enrollmentId: string; reason: 'revoked_during_mint' }) => Promise<void>;
}

export type EnrollLocalDriveEnvResult =
  /**
   * `ownerId` rides the answer so the enroller can scaffold `principals: [owner]` on the machine (D-6, defence in depth);
   * `serverPolicy` rides it so the enroller can scaffold the FILE ops PageSpace may ask for into the machine policy
   * (GA wave 2, Tier A) — the enroller never writes `exec` into machine `ops`, whatever this says (Tier B).
   * `accessLevel` (LEN-7) rides it so the enroller can tell the owner, at the keyboard, what the computer will ask about.
   */
  | {
      ok: true;
      envId: string;
      enrollmentId: string;
      serverKeyId: string;
      serverPublicKey: string;
      ownerId: string;
      serverPolicy: { ops: string[]; checkpoint: boolean };
      accessLevel: AccessLevel | null;
    }
  | { ok: false; reason: 'not_found' | 'revoked' | 'already_enrolled' | 'bad_public_key' | 'race' | EnrollmentCodeDenyReason };

/**
 * The machine presents the one-time code and its freshly generated PUBLIC key;
 * the server pins the key and hands back its own public key for the machine to
 * pin (invariants 2 and 3). Order: find → revoked → already enrolled → key
 * shape → code (the pure gate) → compare-and-set. The key is validated BEFORE
 * the code is checked so a malformed key never consumes a valid code.
 *
 * No owner approval data is read or written (ADR 0010): until 2026-12 this
 * also pinned the owner's passkeys for a check the machine no longer makes.
 */
export async function enrollLocalDriveEnv({
  enrollmentId,
  code,
  machinePublicKey,
  deps,
}: {
  enrollmentId: string;
  code: unknown;
  /** Base64 SPKI DER, as the daemon sent it. */
  machinePublicKey: unknown;
  deps: Pick<LocalEnvIdentityServiceDeps, 'store' | 'now' | 'identity'>;
}): Promise<EnrollLocalDriveEnvResult> {
  const row = await deps.store.findLocalByEnrollmentId(enrollmentId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.revokedAt !== null) return { ok: false, reason: 'revoked' };
  if (row.enrolledAt !== null || row.enrollmentCodeUsedAt !== null) return { ok: false, reason: 'used' };
  if (row.enrollmentCodeHash === null || row.enrollmentCodeExpiresAt === null) return { ok: false, reason: 'not_found' };

  const spki = typeof machinePublicKey === 'string' ? decodeBase64(machinePublicKey) : null;
  if (spki === null || !deps.identity.isEd25519PublicKey(spki)) return { ok: false, reason: 'bad_public_key' };

  const now = deps.now();
  const verdict = verifyEnrollmentCode({
    presented: code,
    storedHash: row.enrollmentCodeHash,
    exp: row.enrollmentCodeExpiresAt.getTime(),
    // Established null by the `used` guard above; the pure gate re-checks it anyway.
    usedAt: null,
    now: now.getTime(),
    hash: deps.identity.hash,
  });
  if (!verdict.ok) return { ok: false, reason: verdict.reason };

  const pinned = await deps.store.pinMachineKey({
    envId: row.envId,
    machinePublicKey: machinePublicKey as string,
    machineKeyFingerprint: deps.identity.fingerprint(spki),
    serverKeyId: deps.identity.signingKey.keyId,
    // The hash this call VERIFIED, so a re-issue that replaced it in the
    // meantime makes this pin lose rather than admit a superseded code.
    enrollmentCodeHash: row.enrollmentCodeHash,
    now,
  });
  // The CAS lost: a concurrent enrollment, revoke or re-issue landed between
  // the read and the write. Honest answer, nothing pinned twice.
  if (!pinned) return { ok: false, reason: 'race' };

  return {
    ok: true,
    envId: row.envId,
    enrollmentId: row.enrollmentId,
    serverKeyId: deps.identity.signingKey.keyId,
    serverPublicKey: Buffer.from(deps.identity.signingKey.publicKey).toString('base64'),
    ownerId: row.ownerId,
    serverPolicy: { ops: [...row.serverPolicy.ops], checkpoint: row.serverPolicy.checkpoint },
    accessLevel: row.accessLevel,
  };
}

export type IssueLocalEnvChallengeResult =
  | { ok: true; nonce: string; expiresAt: Date }
  | { ok: false; reason: 'not_found' | 'not_enrolled' | 'revoked' }
  /** A live, unconsumed challenge is outstanding; ask again once it has expired (`retryAfterMs`). */
  | { ok: false; reason: 'challenge_pending'; retryAfterMs: number }
  /** The compare-and-set lost to a concurrent issue that has since been consumed or expired; retry now. Never `revoked` (Codex P2 on #2537). */
  | { ok: false; reason: 'race' };

/** Is a live (unconsumed, unexpired) challenge outstanding on this row at `now`? */
function pendingChallengeMs(row: DriveEnvLocalRecord, now: Date): number | null {
  if (row.challengeNonce === null || row.challengeUsedAt !== null || row.challengeExpiresAt === null) return null;
  const remaining = row.challengeExpiresAt.getTime() - now.getTime();
  return remaining > 0 ? remaining : null;
}

/**
 * A fresh nonce for the machine to sign — ONE handshake at a time. An
 * outstanding challenge that is unconsumed and unexpired is NOT replaced
 * (Codex C5): a leaked enrollmentId must not let a stranger invalidate the
 * nonce the daemon is about to sign. The store's compare-and-set is the
 * mechanism; the pre-read only chooses the honest answer (`challenge_pending`
 * with the time left) without a write. An expired or consumed one IS replaced.
 */
export async function issueLocalEnvChallenge({
  enrollmentId,
  deps,
}: {
  enrollmentId: string;
  deps: Pick<LocalEnvIdentityServiceDeps, 'store' | 'now' | 'identity'>;
}): Promise<IssueLocalEnvChallengeResult> {
  const row = await deps.store.findLocalByEnrollmentId(enrollmentId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.revokedAt !== null) return { ok: false, reason: 'revoked' };
  if (row.enrolledAt === null) return { ok: false, reason: 'not_enrolled' };
  const now = deps.now();
  const pending = pendingChallengeMs(row, now);
  if (pending !== null) return { ok: false, reason: 'challenge_pending', retryAfterMs: pending };
  const challenge = issueChallenge({ random: deps.identity.random, now: now.getTime(), enrollmentId });
  const expiresAt = new Date(challenge.exp);
  const stored = await deps.store.setChallenge({ envId: row.envId, nonce: challenge.nonce, expiresAt, now });
  if (!stored) {
    // The CAS refused: a concurrent issue won (its challenge is the live one, or
    // was already consumed by its daemon), or a revocation landed, or the row is
    // gone. Re-read and say WHICH — `revoked` (410, permanent) only when the row
    // really says so, or a reconnecting daemon would abandon a valid enrollment.
    const after = await deps.store.findLocalByEnrollmentId(enrollmentId);
    if (!after) return { ok: false, reason: 'not_found' };
    if (after.revokedAt !== null) return { ok: false, reason: 'revoked' };
    const pendingAfter = pendingChallengeMs(after, now);
    if (pendingAfter !== null) return { ok: false, reason: 'challenge_pending', retryAfterMs: pendingAfter };
    return { ok: false, reason: 'race' };
  }
  return { ok: true, nonce: challenge.nonce, expiresAt };
}

export type RedeemLocalEnvChallengeResult =
  | { ok: true; token: string; expiresInMs: number; envId: string }
  | { ok: false; reason: 'not_found' | 'not_enrolled' | 'revoked' | 'no_challenge' | 'race' | ChallengeDenyReason };

/**
 * The machine's signature over the outstanding nonce → an `env:bridge` token.
 * The pure gate decides; the store's compare-and-set consumes the nonce (and
 * records the heartbeat) only on ok; the token is minted only after the CAS
 * won — so a replay, a race, or a forged signature mints nothing.
 *
 * **Mint, then re-read, then (maybe) revoke** (Codex C4). The consume CAS
 * carries `revokedAt IS NULL`, but the mint runs AFTER it, so a revocation
 * landing in that gap would leave a valid token on a revoked machine. Re-read
 * the row after minting: if it is revoked (or gone), revoke the token just
 * minted and answer `revoked`. No valid token survives a revoke. The order is
 * pinned by test — the mint must be visible to the revoker before the re-read
 * decides, or a crash between the two could still strand a live token.
 */
export async function redeemLocalEnvChallenge({
  enrollmentId,
  response,
  deps,
}: {
  enrollmentId: string;
  response: unknown;
  deps: LocalEnvIdentityServiceDeps;
}): Promise<RedeemLocalEnvChallengeResult> {
  const row = await deps.store.findLocalByEnrollmentId(enrollmentId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.revokedAt !== null) return { ok: false, reason: 'revoked' };
  if (row.enrolledAt === null || row.machinePublicKey === null) return { ok: false, reason: 'not_enrolled' };
  // A nonce without its issue stamp cannot be judged (its window is unknown),
  // so it is no challenge at all — the daemon simply asks for a fresh one (C15).
  if (row.challengeNonce === null || row.challengeIssuedAt === null || row.challengeExpiresAt === null) return { ok: false, reason: 'no_challenge' };

  const machinePublicKey = decodeBase64(row.machinePublicKey);
  if (machinePublicKey === null) return { ok: false, reason: 'not_enrolled' };

  const now = deps.now();
  const verdict = verifyChallengeResponse({
    challenge: {
      nonce: row.challengeNonce,
      enrollmentId: row.enrollmentId,
      // The STORED issue time, never fabricated from the expiry (Codex C15):
      // the pure gate refuses an inverted window as malformed.
      iat: row.challengeIssuedAt.getTime(),
      exp: row.challengeExpiresAt.getTime(),
      usedAt: row.challengeUsedAt?.getTime() ?? null,
    },
    response,
    machinePublicKey,
    verify: deps.identity.verify,
    now: now.getTime(),
  });
  if (!verdict.ok) return { ok: false, reason: verdict.reason };

  const consumed = await deps.store.consumeChallenge({ envId: row.envId, nonce: row.challengeNonce, now });
  if (!consumed) return { ok: false, reason: 'race' };

  const policy = getEnvBridgeTokenPolicy({ envId: row.envId, enrollmentId: row.enrollmentId });
  const token = await deps.mintToken(policy, { envId: row.envId, driveId: row.driveId, ownerId: row.ownerId, enrollmentId: row.enrollmentId });

  // C4: re-read AFTER the mint; a revocation that landed since the CAS wins.
  const after = await deps.store.findLocalByEnrollmentId(enrollmentId);
  if (!after || after.revokedAt !== null) {
    await deps.revokeToken(token, { envId: row.envId, enrollmentId: row.enrollmentId, reason: 'revoked_during_mint' });
    return { ok: false, reason: 'revoked' };
  }
  return { ok: true, token, expiresInMs: policy.ttlMs, envId: row.envId };
}

// ---------------------------------------------------------------------------
// Derived connection status
// ---------------------------------------------------------------------------

/**
 * How stale a heartbeat may be before a machine no other replica can vouch for
 * is reported disconnected. The daemon pings well inside this.
 */
export const LOCAL_ENV_HEARTBEAT_WINDOW_MS = 90 * 1000;

/**
 * A local env's status is a READING, never stored: the live socket registry
 * on this replica wins; otherwise a recent heartbeat (written by whichever
 * replica holds the socket) counts; a row that never enrolled or was revoked
 * is disconnected whatever the socket says.
 */
export function deriveLocalEnvStatus({
  enrolledAt,
  revokedAt,
  lastSeenAt,
  liveConnection,
  now,
}: {
  enrolledAt: Date | null;
  revokedAt: Date | null;
  lastSeenAt: Date | null;
  liveConnection: 'connecting' | 'connected' | null;
  now: number;
}): DriveEnvLocalStatus {
  if (enrolledAt === null || revokedAt !== null) return 'disconnected';
  if (liveConnection !== null) return liveConnection;
  if (lastSeenAt !== null && now - lastSeenAt.getTime() <= LOCAL_ENV_HEARTBEAT_WINDOW_MS) return 'connected';
  return 'disconnected';
}

/** The projection of a sibling row (or its absence) into the DTO's local facts — the listing's, and any single-row read's. */
export function localFactsFor(row: DriveEnvRecord, sibling: DriveEnvLocalRecord | undefined, liveConnection: 'connecting' | 'connected' | null, now: number): LocalEnvFacts {
  // No sibling: the owner was erased (Art 17 cascades the machine's identity
  // facts) and the env row survives as the drive's dead local env. It is
  // listed — disconnected, under its own name — rather than hidden or thrown.
  // `enrolled: true` for the dead row, deliberately: with no sibling there is
  // no code to re-issue, and `false` would offer the owner a "new code" that
  // the store must refuse as `not_found`.
  if (!sibling) return { label: row.name, status: 'disconnected', enrolled: true, serverPolicy: DENY_ALL_SERVER_POLICY, ownerId: null, capabilities: null, paused: false, accessLevel: null, effectiveAccessLevel: null, agentExceptions: [] };
  return {
    label: sibling.label,
    status: deriveLocalEnvStatus({ enrolledAt: sibling.enrolledAt, revokedAt: sibling.revokedAt, lastSeenAt: sibling.lastSeenAt, liveConnection, now }),
    enrolled: sibling.enrolledAt !== null,
    // The same parser the signing gate uses, so the DTO never shows an op the server would refuse to sign.
    serverPolicy: toServerPolicyDto(parseServerPolicy(sibling.serverPolicy)),
    ownerId: sibling.ownerId,
    capabilities: sibling.capabilities === null ? null : { ...sibling.capabilities },
    paused: sibling.pausedAt !== null,
    accessLevel: sibling.accessLevel,
    effectiveAccessLevel: sibling.effectiveAccessLevel,
    agentExceptions: sibling.agentExceptions.map((exception) => ({ ...exception })),
  };
}

// ---------------------------------------------------------------------------
// List / rename
// ---------------------------------------------------------------------------

export interface ListDriveEnvsDeps {
  store: Pick<DriveEnvStore, 'list' | 'listLocalFacts'>;
  now: () => Date;
  /** This replica's live bridge-socket registry: what it knows about `envId` right now. */
  liveConnection: (envId: string) => 'connecting' | 'connected' | null;
}

/**
 * The drive's environments, as DTOs.
 *
 * Access is NOT checked here: the caller has already established that this
 * requester may enumerate this drive (that is what naming the drive IS), exactly
 * as `listAgentSessions` treats its filter.
 */
export async function listDriveEnvs({
  driveId,
  deps,
}: {
  driveId: string;
  deps: ListDriveEnvsDeps;
}): Promise<DriveEnvDTO[]> {
  const [rows, locals] = await Promise.all([deps.store.list(driveId), deps.store.listLocalFacts(driveId)]);
  const siblings = new Map(locals.map((sibling) => [sibling.envId, sibling]));
  const now = deps.now().getTime();
  return rows.map((row) =>
    row.substrate === 'local' ? toDriveEnvDTO(row, localFactsFor(row, siblings.get(row.id), deps.liveConnection(row.id), now)) : toDriveEnvDTO(row),
  );
}

export interface RenameDriveEnvDeps {
  store: Pick<DriveEnvStore, 'rename'>;
  now: () => Date;
}

export type RenameDriveEnvResult =
  | { ok: true; env: DriveEnvRecord }
  | { ok: false; reason: 'not_found' | 'name_taken' };

/**
 * Rename an environment.
 *
 * A rename MOVES AN ADDRESS: `(driveId, name)` is unique because pipelines and
 * people target an env by name ("promote to staging"), so renaming is a
 * deliberate admin act and a collision is refused rather than resolved. Nothing
 * else moves — the id, the Sprite key folded from it, and therefore the
 * filesystem are all untouched.
 */
export async function renameDriveEnv({
  envId,
  name,
  deps,
}: {
  envId: string;
  /** Already validated and trimmed by `driveEnvNameSchema` at the boundary. */
  name: string;
  deps: RenameDriveEnvDeps;
}): Promise<RenameDriveEnvResult> {
  const renamed = await deps.store.rename({ envId, name, now: deps.now() });
  if (!renamed.ok) return { ok: false, reason: renamed.reason };
  return { ok: true, env: renamed.env };
}

// ---------------------------------------------------------------------------
// Server policy (local envs) — owner-only, D-6
// ---------------------------------------------------------------------------

export interface SetLocalEnvPausedDeps {
  store: Pick<DriveEnvStore, 'setPaused' | 'findLocalByEnvId'>;
  now: () => Date;
}

export type SetLocalEnvPausedResult =
  | { ok: true; paused: boolean }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'not_owner'; ownerId: string }
  | { ok: false; reason: 'revoked' };

/**
 * STOP / RESUME a local environment's grants (GA wave 3, leaf 3) — without
 * deleting it or revoking its key. While paused, `decideSign` refuses every
 * grant with the typed reason `paused` (wave 1 reserved the slot in the deny
 * order); the caller fails the env's in-flight requests typed `paused` so
 * nothing hangs to its timeout; Resume clears the stamp and the machine
 * carries on with the identity and policy it already had.
 *
 * **Owner-only, by the row, not by a role** ([D-6]) — the same shape as
 * `setLocalEnvServerPolicy`: the security claim is the store's compare-and-set
 * on `(envId, ownerId, revokedAt IS NULL)`, and the read below runs only
 * AFTER a lost CAS, only to choose the honest typed answer.
 */
export async function setLocalEnvPaused({
  envId,
  requesterId,
  paused,
  deps,
}: {
  envId: string;
  /** The acting user — compared against the row's OWNER, never against a drive role. */
  requesterId: string;
  paused: boolean;
  deps: SetLocalEnvPausedDeps;
}): Promise<SetLocalEnvPausedResult> {
  const written = await deps.store.setPaused({ envId, ownerId: requesterId, paused, now: deps.now() });
  if (written) return { ok: true, paused };
  const row = await deps.store.findLocalByEnvId(envId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.revokedAt !== null) return { ok: false, reason: 'revoked' };
  if (row.ownerId !== requesterId) return { ok: false, reason: 'not_owner', ownerId: row.ownerId };
  return { ok: false, reason: 'not_found' };
}

// ---------------------------------------------------------------------------
// Global-assistant visibility — owner-only, D-6; default OFF
// ---------------------------------------------------------------------------

export interface SetGlobalAssistantVisibilityDeps {
  store: Pick<DriveEnvStore, 'setGlobalAssistantVisibility' | 'findLocalByEnvId'>;
  now: () => Date;
}

export type SetGlobalAssistantVisibilityResult =
  | { ok: true; visibleToGlobalAssistant: boolean }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'not_owner'; ownerId: string }
  | { ok: false; reason: 'revoked' };

/**
 * Turn this environment's visibility to the GLOBAL ASSISTANT on or off.
 *
 * The global assistant is the one agent whose context spans every drive a
 * person belongs to, so what it may reach is a deliberate choice rather than a
 * consequence of ownership. The column defaults to `false` and the absence of
 * a value is never a grant.
 *
 * **Visibility is not a grant of authority.** Turning it on changes nothing
 * about WHO may drive the machine: binding is still the enrolling user's alone
 * ([D-6], `decideBind`'s `bind_policy`), and this function cannot widen that by
 * one user. It decides only what the assistant can SEE, and therefore address.
 *
 * **Owner-only, by the row, not by a role** — the same shape as
 * `setLocalEnvPaused` and `setLocalEnvServerPolicy`: the security claim is the
 * store's compare-and-set (`drive_env_local.ownerId`, not revoked), and the
 * read below runs only AFTER a lost CAS, only to choose the honest typed
 * answer.
 */
export async function setGlobalAssistantVisibility({
  envId,
  requesterId,
  visible,
  deps,
}: {
  envId: string;
  /** The acting user — compared against the row's OWNER, never against a drive role. */
  requesterId: string;
  visible: boolean;
  deps: SetGlobalAssistantVisibilityDeps;
}): Promise<SetGlobalAssistantVisibilityResult> {
  const written = await deps.store.setGlobalAssistantVisibility({ envId, ownerId: requesterId, visible, now: deps.now() });
  if (written) return { ok: true, visibleToGlobalAssistant: visible };
  const row = await deps.store.findLocalByEnvId(envId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.revokedAt !== null) return { ok: false, reason: 'revoked' };
  if (row.ownerId !== requesterId) return { ok: false, reason: 'not_owner', ownerId: row.ownerId };
  return { ok: false, reason: 'not_found' };
}

export interface SetLocalEnvServerPolicyDeps {
  store: Pick<DriveEnvStore, 'setServerPolicy' | 'findLocalByEnvId'>;
  now: () => Date;
}

export type SetLocalEnvServerPolicyResult =
  | { ok: true; serverPolicy: DriveEnvServerPolicy }
  /** No `drive_env_local` row: a Sprite env, an unknown id, or a local env whose owner was erased. */
  | { ok: false; reason: 'not_found' }
  /** The requester is not the enrolling user. Carries the owner so the refusal can name who may. */
  | { ok: false; reason: 'not_owner'; ownerId: string }
  | { ok: false; reason: 'revoked' };

/**
 * Replace what PageSpace may ask a LOCAL machine to do — the server's say in
 * the three-way intersection, enforced at signing by `decideSign` (GA wave 1).
 *
 * **Owner-only, by the row, not by a role** ([D-6]): the predicate is
 * `drive_env_local.ownerId = requesterId`, so a drive admin who did not enrol
 * the machine is refused exactly as a stranger is. Drive admins keep Delete
 * and Revoke; they never get Policy.
 *
 * **The security claim is the store's compare-and-set**, not a pre-read: ONE
 * `UPDATE … WHERE envId AND ownerId AND revokedAt IS NULL`. The read below
 * runs only AFTER a lost CAS and only to choose the honest typed answer —
 * it never decides, and a row that changed between the two is answered from
 * the row as it now is.
 */
export async function setLocalEnvServerPolicy({
  envId,
  requesterId,
  serverPolicy,
  deps,
}: {
  envId: string;
  /** The acting user — compared against the row's OWNER, never against a drive role. */
  requesterId: string;
  /** Already validated by `driveEnvServerPolicySchema` at the boundary. */
  serverPolicy: DriveEnvServerPolicy;
  deps: SetLocalEnvServerPolicyDeps;
}): Promise<SetLocalEnvServerPolicyResult> {
  const written = await deps.store.setServerPolicy({ envId, ownerId: requesterId, serverPolicy, now: deps.now() });
  if (written) return { ok: true, serverPolicy };
  const row = await deps.store.findLocalByEnvId(envId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.revokedAt !== null) return { ok: false, reason: 'revoked' };
  if (row.ownerId !== requesterId) return { ok: false, reason: 'not_owner', ownerId: row.ownerId };
  // The CAS lost to nothing this read can see (the row was revoked and un-revoked,
  // or re-owned, between the write and the read): answer from the row as it is —
  // it is live and ours — rather than invent a refusal or claim a write that did not happen.
  return { ok: false, reason: 'revoked' };
}

// ---------------------------------------------------------------------------
// Access level and per-agent exceptions (LEN-7, LEN-8, LEN-11, LEN-13) — owner-only, D-6
// ---------------------------------------------------------------------------

/** The levels in rising order, for "the lower of two levels". */
const LEVEL_ORDER: Readonly<Record<AccessLevel, number>> = { files_only: 0, ask_me: 1, full_access: 2 };

/** The lower of two levels: an exception, a policy file or a machine's report can only lower what the computer allows. */
export function lowerAccessLevel(a: AccessLevel, b: AccessLevel): AccessLevel {
  return (LEVEL_ORDER[a] ?? 0) <= (LEVEL_ORDER[b] ?? 0) ? a : b;
}

export interface SetLocalEnvAccessLevelDeps {
  store: Pick<DriveEnvStore, 'setAccessLevel' | 'findLocalByEnvId'>;
  now: () => Date;
}

export type SetLocalEnvAccessLevelResult =
  | { ok: true; accessLevel: AccessLevel; serverPolicy: DriveEnvServerPolicyDTO }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'not_owner'; ownerId: string }
  | { ok: false; reason: 'revoked' };

/**
 * Set a computer's ACCESS LEVEL — the one knob that says what an agent may do
 * on it (LEN-7). PageSpace's own signing allow-set is derived from the level
 * here (`accessLevelOps`) and written in the SAME compare-and-set, so the two
 * can never disagree; the caller then sends the machine a signed update.
 *
 * **Owner-only, by the row, not by a role** ([D-6]) — the same shape as
 * `setLocalEnvServerPolicy`: the predicate is `drive_env_local.ownerId =
 * requesterId`, so a drive admin who did not enrol the machine is refused
 * exactly as a stranger is. The read below runs only AFTER a lost CAS and only
 * to choose the honest typed answer.
 */
export async function setLocalEnvAccessLevel({
  envId,
  requesterId,
  accessLevel,
  deps,
}: {
  envId: string;
  /** The acting user — compared against the row's OWNER, never against a drive role. */
  requesterId: string;
  accessLevel: AccessLevel;
  deps: SetLocalEnvAccessLevelDeps;
}): Promise<SetLocalEnvAccessLevelResult> {
  const serverPolicy = { ops: accessLevelOps(accessLevel), checkpoint: false };
  const written = await deps.store.setAccessLevel({ envId, ownerId: requesterId, accessLevel, serverPolicy, now: deps.now() });
  if (written) return { ok: true, accessLevel, serverPolicy };
  const row = await deps.store.findLocalByEnvId(envId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.revokedAt !== null) return { ok: false, reason: 'revoked' };
  if (row.ownerId !== requesterId) return { ok: false, reason: 'not_owner', ownerId: row.ownerId };
  return { ok: false, reason: 'revoked' };
}

export interface SetLocalEnvAgentExceptionsDeps {
  store: Pick<DriveEnvStore, 'setAgentExceptions' | 'findLocalByEnvId'>;
  now: () => Date;
}

export type SetLocalEnvAgentExceptionsResult =
  | { ok: true; agentExceptions: readonly DriveEnvAgentException[] }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'not_owner'; ownerId: string }
  | { ok: false; reason: 'revoked' };

/**
 * Replace a computer's per-agent exceptions (LEN-13): the whole list, each
 * entry No access or Ask me for the global assistant or one agent page. The
 * route validates the list against the closed schema and the rule that Ask me
 * is offered only at Full access before calling; this writes it as given.
 *
 * **Owner-only, by the row** ([D-6]): the store's compare-and-set is the
 * security claim, and the read runs only after a lost CAS to choose the
 * honest typed answer.
 */
export async function setLocalEnvAgentExceptions({
  envId,
  requesterId,
  agentExceptions,
  deps,
}: {
  envId: string;
  requesterId: string;
  /** Already validated at the boundary. */
  agentExceptions: readonly DriveEnvAgentException[];
  deps: SetLocalEnvAgentExceptionsDeps;
}): Promise<SetLocalEnvAgentExceptionsResult> {
  const written = await deps.store.setAgentExceptions({ envId, ownerId: requesterId, agentExceptions: [...agentExceptions], now: deps.now() });
  if (written) return { ok: true, agentExceptions };
  const row = await deps.store.findLocalByEnvId(envId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.revokedAt !== null) return { ok: false, reason: 'revoked' };
  if (row.ownerId !== requesterId) return { ok: false, reason: 'not_owner', ownerId: row.ownerId };
  return { ok: false, reason: 'revoked' };
}

/**
 * Record the level a computer EFFECTIVELY applies, from its signed
 * `access_level_result` (LEN-8). The machine reports the level it was sent
 * and the one its own policy file left it with; only the lower of that and
 * the level the row carries is ever stored, so a report can lower what the
 * owner sees and never raise it. A computer with no stored level yet records
 * nothing: its level is not chosen.
 */
export async function recordLocalEnvEffectiveAccessLevel({
  envId,
  reported,
  deps,
}: {
  envId: string;
  /** The `effectiveLevel` the machine signed. */
  reported: AccessLevel;
  deps: { store: Pick<DriveEnvStore, 'recordEffectiveAccessLevel' | 'findLocalByEnvId'>; now: () => Date };
}): Promise<boolean> {
  const row = await deps.store.findLocalByEnvId(envId);
  if (!row || row.accessLevel === null || row.revokedAt !== null) return false;
  return deps.store.recordEffectiveAccessLevel({ envId, effectiveAccessLevel: lowerAccessLevel(row.accessLevel, reported), now: deps.now() });
}

// ---------------------------------------------------------------------------
// The shared teardown step (delete and rebuild both need it)
// ---------------------------------------------------------------------------

/** The env row, in the shape the shared lifecycle planner decides on. */
function toLifecycleRow(row: DriveEnvRecord): SpriteHolderLifecycleRow {
  return {
    holderId: row.id,
    spriteKey: row.spriteKey,
    sandboxId: row.sandboxId,
    spriteInstanceId: row.spriteInstanceId,
    egressPolicyToken: row.egressPolicyToken,
    teardownRequestedAt: row.teardownRequestedAt,
    spriteTornDownAt: row.spriteTornDownAt,
    // An env has no `endedAt` column and no ended state — it is deleted, never
    // ended. Pinned null so the shared planner reads the row exactly as it is
    // rather than inferring a session-shaped lifecycle the env does not have.
    endedAt: null,
    lastActiveAt: row.lastActiveAt,
  };
}

interface TeardownEnvSpriteDeps {
  store: Pick<DriveEnvStore, 'requestTeardown' | 'stampSpriteTornDown'>;
  host: SandboxHost;
  now: () => Date;
}

type TeardownEnvSpriteResult =
  /** The Sprite is gone. `stamped` is false when a concurrent provision won the CAS — see below. */
  | { ok: true; stamped: boolean }
  | { ok: false; detail: string };

/**
 * Kill an env's Sprite: intent first, kill second, confirmation third.
 *
 * The order is the crash contract, and it is the same one `endAgentSession`
 * follows for the same reason. `teardownRequestedAt` is written BEFORE the kill
 * so that a process dying mid-teardown leaves a durable record of the INTENT.
 * The confirmation stamp goes on afterwards under a CAS on the INSTANCE, because
 * a concurrent provision may have put a LIVE replacement into this row, and
 * marking that one torn down would hide a billing VM from every pointer there is.
 *
 * **This is the REBUILD path only.** `deleteDriveEnv` does not come through
 * here: it kills after the row is gone, where there is no row to stamp and the
 * reclaim outbox is the record. Rebuild by definition keeps the row, so it is
 * the one caller that still needs intent-before-kill.
 *
 * **What recovers a failed kill here, and the one gap in it.** `drive_envs` is a
 * row source of `reconcileOrphanSprites`, enumerated on exactly the predicate
 * this function leaves behind — a teardown intent stamped, no confirmation, a
 * sandbox still pointed at — so an env whose kill failed is normally retried on
 * the next tick under the same instance-CAS guard a session gets, rather than
 * waiting for a person to press rebuild again.
 *
 * That retry licence is `teardownRequestedAt`, and **a concurrent `ensure` can
 * clear it**: a resume verdict's stamps reset the teardown request as part of
 * recording that the holder is live again (`plan-workspace-lifecycle.ts`, the
 * `resume` arm). So the sequence "kill fails ⇒ somebody opens a shell in the env
 * ⇒ the resume clears the intent" leaves a VM this process knows it failed to
 * kill with nothing enumerating it: the row reads live, and it IS live, so no
 * source claims it. It stops being an orphan and becomes an env whose machine
 * was never actually replaced — wrong for a rebuild, but not leaked, and the
 * next rebuild kills it.
 *
 * Not closed here on purpose: re-stamping the intent after a failed kill would
 * race the very resume that cleared it, and stamping a teardown intent onto a
 * row a user is actively working in is how you get the reconciler to destroy a
 * live filesystem — the one mistake this whole subsystem is built to avoid. The
 * honest mitigation is the ERROR below, which surfaces the failed kill at the
 * moment it happens rather than relying on a cron to notice later.
 */
async function teardownEnvSprite({
  envId,
  sandboxId,
  expectedInstanceId,
  row,
  deps,
}: {
  envId: string;
  sandboxId: string;
  expectedInstanceId: string | null;
  row: DriveEnvRecord;
  deps: TeardownEnvSpriteDeps;
}): Promise<TeardownEnvSpriteResult> {
  const now = deps.now();
  // WHICH columns a confirmed teardown stamps stays the shared planner's
  // decision, not this module's: an env is a Sprite holder, and "what does
  // killing a holder's VM record" is precisely the question that planner
  // answers for both holder kinds. (Its `endedAt` stamp is dropped by
  // `envStampColumns` — `drive_envs` has no such column.)
  const plan = planSpriteHolderLifecycle({
    row: toLifecycleRow(row),
    intent: 'end',
    // Ignored for `end`: the planner decides cleanup BEFORE the authorization
    // gate, because releasing compute must never be blocked by losing access to
    // it. Passing `true` documents that this path deliberately does not gate.
    canRun: true,
    now,
  });
  // Not a teardown verdict means the row does not believe it holds a live
  // Sprite — it was torn down between this caller's read and the planner's
  // reading of it. Nothing to kill and nothing to stamp: inventing stamps here
  // would write a confirmation this call never confirmed.
  if (plan.action !== 'teardown') return { ok: true, stamped: false };
  const stamps = plan.stamps;

  await deps.store.requestTeardown({ envId, sandboxId, spriteInstanceId: expectedInstanceId, at: now });

  try {
    await deps.host.kill({ sandboxId, expectedInstanceId });
  } catch (error) {
    // A DIFFERENT VM holds this name now, so the one we targeted is already gone
    // — confirmed enough to stamp (the CAS below still refuses if the row has
    // moved on to that replacement).
    if (!(error instanceof SandboxSpriteReplacedError)) {
      // A real failure: the VM may still be running, and it bills until
      // something kills it. LOGGED here rather than only returned, because the
      // cron retry that would otherwise cover this can have its licence cleared
      // by a concurrent ensure (see the doc above) — so this line is the one
      // signal guaranteed to be emitted at the moment the kill fails.
      loggers.ai.error(
        'Drive environment sprite teardown failed; env row keeps its teardown intent',
        error instanceof Error ? error : new Error(String(error)),
        { envId, sandboxId },
      );
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  const stamped = await deps.store.stampSpriteTornDown({ envId, sandboxId, spriteInstanceId: expectedInstanceId, stamps });
  return { ok: true, stamped };
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

export interface DeleteDriveEnvDeps {
  /**
   * No teardown stamps here, unlike `RebuildDriveEnvDeps`: this verb kills the
   * Sprite AFTER the row is gone, so there is no row left to stamp an intent or
   * a confirmation onto. The reclaim outbox holds that record instead.
   */
  store: Pick<DriveEnvStore, 'findById' | 'countLiveSessionsInEnv' | 'deleteIfUnoccupied'>;
  host: SandboxHost;
  now: () => Date;
  /**
   * Timer seam for the post-commit kill's deadline. Production leaves it unset
   * and gets `setTimeout`; a test injects one so "the delete answers without
   * waiting for a control plane that never replies" is assertable in
   * microseconds rather than by really waiting five seconds.
   */
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
}

export type DeleteDriveEnvResult =
  | { ok: true; spriteTornDown: boolean }
  | { ok: false; reason: 'not_found' }
  /** Sessions are still live in here and `force` was not given. Nothing was touched. */
  | { ok: false; reason: 'live_sessions'; liveSessionCount: number }
  /**
   * The owner's Home env, which is never deleted (forced or not): every
   * auto-created session runs in it, and its identity — `createdAt` included,
   * which the sidebar's "Previous sessions" is keyed on — must stay stable.
   * `rebuildDriveEnv` is how Home is wiped; a rename is still allowed.
   */
  | { ok: false; reason: 'is_home' };

/**
 * Delete an environment — the destructive verb, and the only one that takes a
 * shared filesystem with it.
 *
 * The flow, in the order the invariants require:
 *
 *  1. **Guard, cheaply.** Refuse while sessions are live inside the env, unless
 *     `force`. This read is deliberately NOT the authoritative guard — it is the
 *     one that refuses without taking a lock, which is what makes the common
 *     case cost nothing.
 *  2. **Delete, atomically guarded.** `deleteIfUnoccupied` repeats the count
 *     inside one transaction holding `FOR UPDATE` on the env row, and THAT is
 *     the guard that decides: a session cannot bind between the count and the
 *     delete, because binding needs an FK lock on the row this transaction
 *     holds. The cascade then removes bound sessions (and their panes, rev
 *     counters and shells).
 *  3. **Kill, once nothing can be harmed by it.** Only after the row is gone.
 *
 * **The kill comes LAST, and the order is the whole safety property.** It used
 * to come second — kill, then delete under the lock — and that was wrong in a
 * way the refusal disguised: a session binding between the unlocked count and
 * the kill had the environment's machine destroyed under it, and then the
 * authoritative re-count refused the delete and told the caller the delete had
 * FAILED. Nothing was deleted, so the failure read as "nothing happened" — but
 * the shared filesystem was already gone, and an env's entire contract with its
 * users is that the files stay put. Killing after the delete cannot reach a
 * live session at all: once the row is gone no session is bound to it and none
 * can become bound (the FK has nothing to point at), so by construction there
 * is nobody left to harm.
 *
 * **What happens to a kill that fails now.** The row is already gone, so this
 * function cannot hold the pointer for a retry — the reclaim outbox does,
 * which is precisely what it exists for. The AFTER DELETE trigger fires
 * `WHEN sandboxId IS NOT NULL AND spriteTornDownAt IS NULL` — true for exactly
 * the rows whose Sprite we are about to kill — and parks the pointer inside the
 * deleting transaction. So the pointer OUTLIVES the row unconditionally, and
 * `reconcileOrphanSprites` drains the outbox with a retry that never gives up
 * and an attempt count that makes a stuck VM visible. The kill here is an
 * OPTIMISATION on that: it reclaims promptly in the overwhelming common case,
 * and when it fails the cron finishes the job. `killSprite` is idempotent, so
 * the cron re-killing a VM this call already destroyed is a no-op that then
 * releases the outbox row.
 *
 * This is the one place the reclaim outbox is load-bearing rather than a crash
 * net, and that is a deliberate trade: a lingering VM costs money until the next
 * cron tick, a destroyed filesystem costs someone their work.
 *
 * The cascade cannot strand a VM: an env-bound session is CHECK-forbidden from
 * holding Sprite pointers (`agent_workspaces_env_no_sprite_check`), so the only
 * machine in play is the env's own. That is also why `force` does not need to
 * end sessions one by one first — there is nothing in a session row for an
 * orderly end to release.
 */
export async function deleteDriveEnv({
  envId,
  force,
  beforeDelete,
  deps,
}: {
  envId: string;
  /** Override the live-session guard. Nothing else in this flow consults it. */
  force: boolean;
  /**
   * Runs inside the delete transaction, under the row lock, after the guard
   * has passed and before the row goes — for an act that must not happen when
   * the delete is refused. The local-env machine revoke is the only caller.
   */
  beforeDelete?: () => Promise<void>;
  deps: DeleteDriveEnvDeps;
}): Promise<DeleteDriveEnvResult> {
  const row = await deps.store.findById(envId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.isHome) return { ok: false, reason: 'is_home' };

  // Step 1. Cheap and non-authoritative — see the docblock. Its only job is to
  // refuse the common "you have sessions open in here" case without taking a
  // lock. It is safe for this read to be stale in EITHER direction now: nothing
  // is destroyed until step 2, which re-decides under the lock.
  const liveSessionCount = await deps.store.countLiveSessionsInEnv(envId);
  const plan = planEnvDelete({ row, liveSessionCount, force });

  if (plan.action === 'deny_live_sessions') {
    return { ok: false, reason: 'live_sessions', liveSessionCount: plan.liveSessionCount };
  }

  // Step 2. THE guard. A refusal here means nothing was touched — which is now
  // literally true, where before it meant "nothing was deleted, but the machine
  // is already gone".
  const deleted = await deps.store.deleteIfUnoccupied({ envId, force, beforeDelete });
  if (!deleted.ok) {
    // `not_found`: a concurrent delete removed the row first. The env is gone
    // either way, which is what the caller asked for — but say so honestly
    // rather than claim this call is what killed the Sprite.
    if (deleted.reason === 'not_found') return { ok: false, reason: 'not_found' };
    // `live_sessions`: a session bound between step 1 and the lock. Refusing
    // costs that session nothing at all; cascading it away would cost someone
    // their work.
    return { ok: false, reason: 'live_sessions', liveSessionCount: deleted.liveSessionCount };
  }

  // Step 3. The row is gone, so this kill can no longer reach a live session.
  // Reclamation is guaranteed either way: the row was deleted while it still
  // read live, so the AFTER DELETE trigger parked the pointer in the outbox for
  // the cron to drain. (The one interleaving where it did NOT — a rebuild
  // confirming a teardown between this function's read and the delete — is the
  // case where there is nothing left to reclaim, because that rebuild already
  // killed the VM. The kill below is instance-guarded, so it cannot touch the
  // replacement it minted.) Killing here is therefore an optimisation on the
  // outbox: promptness is worth a network call, and a failure costs a cron tick
  // rather than a leak.
  if (plan.action !== 'delete_then_teardown') return { ok: true, spriteTornDown: false };
  const spriteTornDown = await killDeletedEnvSprite({
    envId,
    sandboxId: plan.sandboxId,
    expectedInstanceId: plan.expectedInstanceId,
    deps,
  });
  return { ok: true, spriteTornDown };
}

/**
 * How long the DELETE request is willing to WAIT for the post-commit kill before
 * handing it to the reclaim outbox and answering.
 *
 * Deliberately short. The delete has already committed by the time this runs, so
 * every millisecond spent here is a user waiting on work whose outcome cannot
 * change their answer — the environment is gone either way. `SandboxHost.kill`
 * has no deadline of its own (it is `getSprite` + `deleteSprite` against a
 * control plane), so without this a stalled provider holds the request open long
 * after the only thing the caller asked for has succeeded.
 */
const ENV_DELETE_KILL_WAIT_MS = 5_000;

/**
 * Best-effort kill of the Sprite belonging to an env row that has ALREADY been
 * deleted. Never throws, never blocks for long, and never reports a failure to
 * the caller, because by this point there is no failure the caller could act on:
 * the env is gone (which is what they asked for) and the outbox owns the retry.
 *
 * Returns whether the kill was CONFIRMED — reported to the caller as
 * `spriteTornDown` and audited, so "did this request also stop the machine"
 * stays an honest answer rather than an assumed one. A timeout answers `false`,
 * which is exactly right: we do not know that we stopped it.
 *
 * **"Never throws" is structural here, not a promise about the host.** Everything
 * this function does happens AFTER the row delete has committed, so anything it
 * lets escape converts a delete that succeeded into a 500 for the caller — the
 * precise failure the post-commit ordering exists to prevent. `SandboxHost.kill`
 * returns a promise, but it is an interface: an implementation that is not
 * `async` could throw synchronously, before the rejection handler is ever
 * attached. The logging could throw too. So the whole body is guarded and the
 * guard ANSWERS rather than propagates — the contract does not depend on every
 * present and future `SandboxHost` remembering to be `async`, nor on a logger
 * behaving.
 *
 * **The timeout does not cancel the underlying call, and does not need to.**
 * `SandboxHost.kill` takes no `AbortSignal`, so the provider request runs on
 * after we stop waiting — which is harmless here in a way it would not be for an
 * ordinary operation: the call is idempotent, nothing downstream reads its
 * result, and the outbox reclaims the VM whether it lands or not. The failure
 * modes it could leave behind (killed late, or not killed at all) are both
 * states the reconciler already handles by design. What we must not do is leave
 * the promise unobserved, so its rejection is caught rather than allowed to
 * surface as an unhandled rejection long after this function returned.
 *
 * `expectedInstanceId` is load-bearing exactly as it is on every other kill
 * path: the name is reused across re-creates, so an unqualified "destroy
 * whatever holds this name" could destroy a replacement that legitimately took
 * it. A `SandboxSpriteReplacedError` therefore means our target is already gone
 * — nothing to do, and NOT a confirmation, because the outbox row must go on
 * chasing whatever is alive under that name now.
 */
async function killDeletedEnvSprite({
  envId,
  sandboxId,
  expectedInstanceId,
  deps,
}: {
  envId: string;
  sandboxId: string;
  expectedInstanceId: string | null;
  deps: Pick<DeleteDriveEnvDeps, 'host' | 'setTimeoutFn'>;
}): Promise<boolean> {
  const TIMED_OUT = Symbol('timed_out');
  const setTimeoutFn = deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    // `.catch` observes the promise exactly once, immediately, so a rejection
    // arriving long after the deadline won cannot surface as an unhandled
    // rejection. A SYNCHRONOUS throw (a non-`async` host) never reaches it and is
    // caught by the block below instead — which is why that block exists.
    const kill = deps.host
      .kill({ sandboxId, expectedInstanceId })
      .then(() => ({ ok: true as const }))
      .catch((error: unknown) => ({ ok: false as const, error }));

    const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeoutFn(() => resolve(TIMED_OUT), ENV_DELETE_KILL_WAIT_MS);
    });

    const outcome = await Promise.race([kill, deadline]);

    if (outcome === TIMED_OUT) {
      loggers.ai.warn(
        'Drive environment sprite kill did not answer in time; answering the delete and leaving the VM to the reclaim outbox',
        { envId, sandboxId, waitedMs: ENV_DELETE_KILL_WAIT_MS },
      );
      return false;
    }
    if (outcome.ok) return true;
    if (outcome.error instanceof SandboxSpriteReplacedError) return false;
    // Logged, not swallowed silently: the outbox will retry forever, but a kill
    // that fails is still the signal that something is wrong with the substrate,
    // and a VM that keeps refusing to die bills the whole time.
    loggers.ai.error(
      'Drive environment sprite kill failed after the row was deleted; reclaim outbox will retry',
      outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error)),
      { envId, sandboxId },
    );
    return false;
  } catch (error) {
    // Nothing above SHOULD reach here — the kill's own rejection is handled, and
    // the rest is logging. It exists because this runs after the commit, where
    // "should not" is not a good enough reason to let an exception turn a delete
    // that succeeded into a 500. Answering `false` is accurate: we did not
    // confirm the machine stopped, and the outbox will.
    loggers.ai.error(
      'Drive environment sprite cleanup threw after the row was deleted; the env IS deleted and the reclaim outbox will retry',
      error instanceof Error ? error : new Error(String(error)),
      { envId, sandboxId },
    );
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Rebuild
// ---------------------------------------------------------------------------

export interface RebuildDriveEnvDeps {
  store: Pick<DriveEnvStore, 'findById' | 'requestTeardown' | 'stampSpriteTornDown'>;
  host: SandboxHost;
  /**
   * Provision this env's Sprite — the app's binding of the holder-neutral
   * `ensureSpriteHolderSandbox` with the env's key derivation, authorization,
   * egress and quota deps.
   *
   * Injected rather than composed here for the reason
   * `agent-workspace-sprite.ts` gives about its own seams: every one of those
   * deps is deployment IO (a Sprite driver, a secret, a network policy), and a
   * service module that reached for them could not be tested without them.
   * Crucially this is `ensure`, not a second provisioning path — the CAS that
   * serializes concurrent provisions of one holder only works if every
   * provisioner runs the same one.
   */
  ensureSandbox: (row: DriveEnvRecord) => Promise<EnsureSpriteHolderSandboxResult>;
  now: () => Date;
  /**
   * SEAT-9 (review #2761): whether the env's drive may start compute — a lapsed org rebuilds nothing.
   * Required, never defaulted (compute-gate `admitDriveOrgActive`).
   */
  admitOrgActive: (input: { driveId: string }) => Promise<{ allowed: true } | { allowed: false; code: 'org_lapsed'; message: string }>;
}

export type RebuildDriveEnvResult =
  | { ok: true; sandboxId: string }
  | { ok: false; reason: 'not_found' }
  /** A LOCAL env has no Sprite to replace: rebuild is a Sprite verb (C1). Nothing is torn down or provisioned. */
  | { ok: false; reason: 'substrate_unsupported' }
  | { ok: false; reason: 'teardown_failed'; detail: string }
  /** SEAT-9: the drive's org is lapsed. Nothing is torn down or provisioned. */
  | { ok: false; reason: 'org_lapsed'; message: string }
  /** The old Sprite is gone but the new one could not be minted. The env survives, machineless, and the next ensure retries. */
  | { ok: false; reason: 'provision_failed'; detail: string };

/**
 * Rebuild an environment: destroy its machine and give it a fresh one, under the
 * SAME env id.
 *
 * The admin escape hatch for an env someone has broken from the inside — a wedged
 * daemon, a full disk, a dependency tree past saving. It is destructive by
 * design: the filesystem does not survive, which is precisely what the caller is
 * asking for, and is why this is an owner/admin verb rather than something a
 * session can trigger on its own behalf.
 *
 * **Teardown must be CONFIRMED before the re-provision**, and this is the one
 * place that ordering is subtle: Sprite names are deterministic in the env id, so
 * provisioning again without a confirmed kill resumes the SAME name and hands
 * back the SAME disk. The user would be told their environment was rebuilt while
 * looking at the files they asked to be rid of. So a failed kill aborts, and the
 * env keeps the machine it had.
 *
 * The window between the two steps is deliberately left open rather than locked:
 * an env whose Sprite is torn down and not yet replaced is an ORDINARY state
 * (`status: 'stopped'`), reachable by a reclaim just as easily as by a rebuild,
 * and the next ensure — this one or anyone's — provisions from it correctly.
 */
export async function rebuildDriveEnv({
  envId,
  deps,
}: {
  envId: string;
  deps: RebuildDriveEnvDeps;
}): Promise<RebuildDriveEnvResult> {
  const row = await deps.store.findById(envId);
  if (!row) return { ok: false, reason: 'not_found' };
  // C1: the user's own machine has no Sprite to destroy and re-mint. Refuse
  // BEFORE the teardown and before the provisioner is ever consulted.
  if (row.substrate === 'local') return { ok: false, reason: 'substrate_unsupported' };
  // SEAT-9: a lapsed org starts no compute — refused before the old machine is destroyed.
  const active = await deps.admitOrgActive({ driveId: row.driveId });
  if (!active.allowed) return { ok: false, reason: 'org_lapsed', message: active.message };

  if (row.sandboxId !== null && row.spriteTornDownAt === null) {
    const teardown = await teardownEnvSprite({
      envId,
      sandboxId: row.sandboxId,
      expectedInstanceId: row.spriteInstanceId,
      row,
      deps,
    });
    if (!teardown.ok) return { ok: false, reason: 'teardown_failed', detail: teardown.detail };
    // `stamped: false` means the confirmation CAS refused: a concurrent
    // provision put a LIVE replacement on this row while we were killing the
    // old VM. For a DELETE that is survivable (the row goes and the AFTER
    // DELETE trigger reclaims the replacement) — for a REBUILD it is not.
    // Continuing would re-read a row pointing at a live machine, resume it, and
    // report `rebuilt: true` over a filesystem this call never destroyed, which
    // is precisely the lie the kill-before-provision ordering exists to
    // prevent. Abort and let the caller retry against the current machine.
    if (!teardown.stamped) {
      return { ok: false, reason: 'teardown_failed', detail: 'teardown_not_confirmed' };
    }
  }

  // Re-read: the teardown just moved this row's stamps, and the provisioner
  // plans from the pointer columns. Handing it the pre-teardown snapshot would
  // ask it to decide against a Sprite that no longer exists.
  const fresh = await deps.store.findById(envId);
  if (!fresh) return { ok: false, reason: 'not_found' };

  const provisioned = await deps.ensureSandbox(fresh);
  if (!provisioned.ok) {
    return {
      ok: false,
      reason: 'provision_failed',
      detail: provisioned.detail ?? provisioned.denial ?? provisioned.reason,
    };
  }
  return { ok: true, sandboxId: provisioned.sandboxId };
}
