/**
 * Authorization gate for agent code execution.
 *
 * Code execution is the highest-risk surface in the product: the Fly Sprite
 * microVM contains the risk of *escape*, but authorization, kill-switch, and
 * quota gating are entirely ours. `canRunCode` composes the existing
 * drive-permission helpers and is the single chokepoint every invocation must pass.
 *
 * Fail-closed by construction: it never throws — any error (including a DB
 * outage inside an injected dependency) resolves to a denial. The kill-switch
 * is checked first (cheap, no DB) so a disabled feature denies before any
 * database round-trip.
 *
 * Deployment capability is resolved once by `isSandboxAvailable`: billing-disabled
 * tenant/on-prem installations use finite deployment limits instead of a synthetic
 * personal paid tier. This gate also authorizes local bridge binding, so personal
 * Free normalization must not remove self-hosted execution capability.
 *
 * Tier gate, not admin gate: the sandbox is a paid feature (Pro tier and
 * above) — session/chat/panes/GitHub-tool access is open to every
 * authenticated user, but running code costs real compute, so this chokepoint
 * checks the session's PAYER's subscription tier (drive owner, or the
 * session's own owner when driveless), not the acting user's own tier —
 * see `resolveSandboxPayerTier`. A free-tier member of a Pro-owned drive is
 * still eligible, billed to the drive's owner, matching how billing/quota
 * already resolve tier.
 *
 * Free includes one machine, once the operator turns it on: the payer's own Home env. A caller names the
 * env the run is in (`envId`) and this gate reads its row to decide whether it is
 * Home; the caller's word is never enough, and an unnamed env is refused.
 *
 * The actor user always clears the drive edit-access gate (owner, admin, or
 * MEMBER-role collaborator — a VIEWER cannot spend the payer's compute),
 * regardless of origin. Agent-origin runs additionally require the agent page
 * to hold drive edit access (defence in depth): both the human who triggered
 * the run and the agent acting on their behalf must be entitled, so a viewer
 * can't escalate through an agent that happens to have edit access.
 *
 * `enabledTools` (agent config) is NOT a security boundary — this is.
 */

import type { DrivePermissionLevel, PermissionLevel } from '../../permissions/permissions';
import type { HomeEnvRef } from '../drive-envs/home-env';
import { isFreeHomeComputeEnabled, resolveSandboxPayerTier, isSandboxAvailable } from '../../billing/sandbox-eligibility';
import type { SubscriptionTier } from '../../billing/subscription-tiers';
import { payerForDrive, type LookupDriveBillingFacts } from '../../billing/sandbox-payer';
import { computeChargeFor, type ComputeCharge } from '../../billing/compute-charge';
import type { MachineFundingRefusal } from '../../billing/machine-funding';
import type { OrgPolicies } from '../../organizations/policies-core';
import { sandboxDecision } from '../../organizations/org-action-decisions';
import type { AccessActor } from '../../permissions/access-actor';

export type CodeExecutionDenialReason =
  | 'kill_switch_off'
  | 'tier_ineligible'
  /** The payer has nothing left to spend, and this call would start or wake a machine. */
  | MachineFundingRefusal
  /** SEAT-9: the paying org is lapsed — it starts no sandbox until it reactivates (named apart from a plan that lacks sandboxes). */
  | 'org_lapsed'
  | 'no_drive_access'
  | 'insufficient_role'
  | 'no_agent_access'
  | 'org_policy'
  | 'error';

export type CanRunCodeResult =
  | { ok: true }
  | { ok: false; reason: CodeExecutionDenialReason };

/**
 * IO dependencies, injected so tests exercise the composition logic with fakes
 * instead of mocking the database. Defaults wire the real implementations.
 */
export interface CanRunCodeDeps {
  getUserDrivePermissions: (
    actor: AccessActor,
    driveId: string,
  ) => Promise<DrivePermissionLevel | null>;
  lookupDriveBillingFacts: LookupDriveBillingFacts;
  getUserSubscriptionTier: (userId: string) => Promise<SubscriptionTier>;
  getAgentAccessLevel: (
    agentPageId: string,
    targetPageId: string,
  ) => Promise<PermissionLevel | null>;
  isCodeExecutionEnabled: () => boolean;
  /** POL-10: the drive's org policies, read live; null when the drive has no org (unrestricted). */
  getDriveOrgPolicies: (driveId: string) => Promise<OrgPolicies | null>;
  /** SEAT-9 / WAL-8: whether the paying org is lapsed (then it confers no tier, so no sandbox). Absent: read as paid. */
  isOrgLapsed?: (orgId: string) => Promise<boolean>;
  /** Is this env the drive's Home env? Asked only of a payer whose plan covers nothing else. Absent: no. */
  isHomeEnv?: (ref: HomeEnvRef) => Promise<boolean>;
  /** Why whoever pays cannot fund a machine, or null when they can. Asked only under `startsMachine`, once everything else allows the run. Absent: refused. */
  machineFundingRefusal?: (charge: ComputeCharge) => Promise<MachineFundingRefusal | null>;
}

export interface CanRunCodeInput {
  /** Who is asking to run code: their credential decides drive access, sign-in policy included. */
  actor: AccessActor;
  /** Absent for global (non-drive) contexts; drive-scoped checks are skipped when
   *  driveId is not provided. */
  driveId?: string;
  /** The persistent env the run is in, when it is in one. A Free payer is eligible only when it is their Home env. */
  envId?: string | null;
  /** The session's own owner — distinct from the actor — used to
   *  resolve the PAYER for the tier-eligibility gate. Falls back to the actor
   *  when a call site hasn't threaded it yet (denies more strictly, never
   *  grants incorrectly). */
  ownerId?: string;
  /**
   * This call may start or wake the machine, so whoever pays must have credits. Leave it off to reach files on a machine: someone with
   * no credits can still open and delete what is theirs.
   */
  startsMachine?: boolean;
  /**
   * This call runs on no machine: an API-only GitHub tool (#3320). Every access check still applies. The plan check
   * asks only whether the payer's plan includes a machine at all, because there is no env to name: a Free payer whose
   * plan includes Home passes without being in it.
   */
  machineless?: boolean;
  requestOrigin?: 'user' | 'agent';
  agentPageId?: string;
  deps?: CanRunCodeDeps;
}

/**
 * Global kill-switch. Default OFF: only the literal env value 'true' enables
 * execution; an unset value keeps it disabled.
 *
 * Read directly from `process.env`, NOT via `getValidatedEnv()`: this gate runs
 * in BOTH the web app and the realtime service (the terminal PTY auth path), and
 * realtime's lean env does not satisfy the full web schema — `getValidatedEnv()`
 * THROWS there, which previously flipped the switch OFF and denied every terminal
 * with `kill_switch_off` even when the flag was on. The flag is a non-secret
 * string, so a direct, service-agnostic read is correct here.
 */
export function isCodeExecutionEnabled(): boolean {
  return process.env.CODE_EXECUTION_ENABLED === 'true';
}

/**
 * Why this charge's wallet cannot open a metered machine window, or null when it can. A read: it holds nothing. An org charge asks the org's
 * pool; a person's asks the credit gate's own rule, hold and reserve floor included.
 */
export async function machineFundingRefusal(charge: ComputeCharge): Promise<MachineFundingRefusal | null> {
  const { isBillingEnabled } = await import('../../deployment-mode');
  if (!isBillingEnabled()) return null;
  if (charge.kind === 'org') return (await import('../../billing/credit-gate')).orgPoolRefusal(charge.orgId);
  const { resolveComputeChargeTier } = await import('../../billing/compute-gate');
  const [{ readSpendableCents }, { evaluateGate }, { MACHINE_HOLD_ESTIMATE_CENTS, RESERVE_FLOOR_CENTS }] = await Promise.all([
    import('../../billing/credit-balance'),
    import('../../billing/credit-core'),
    import('../../billing/credit-pricing'),
  ]);
  const { resolveOwnCreditsPayer } = await import('../../billing/agent-billing-owner');
  // A claimed agent spends its owner's credits, as at the gate.
  const payer = await resolveOwnCreditsPayer({ userId: charge.userId, tier: await resolveComputeChargeTier(charge) });
  const spendable = await readSpendableCents(payer.payerId, payer.tier);
  const { allowed } = evaluateGate({
    billingEnabled: true,
    balance: { monthlyCents: spendable, topupCents: 0 },
    estCostCents: MACHINE_HOLD_ESTIMATE_CENTS,
    reserveFloorCents: RESERVE_FLOOR_CENTS,
  });
  return allowed ? null : 'no_credits';
}

// The real authz helpers pull in the database; import them lazily so callers
// that inject fakes (and the unit tests) never load the DB module graph.
const defaultDeps: CanRunCodeDeps = {
  isOrgLapsed: async (orgId) => !(await import('../../organizations/status').then((m) => m.isOrgActive(orgId))),
  getUserDrivePermissions: (actor, driveId) =>
    import('../../permissions/permissions').then((m) =>
      m.getUserDrivePermissions(actor, driveId),
    ),
  lookupDriveBillingFacts: (driveId) =>
    import('../../billing/sandbox-payer').then((m) => m.lookupDriveBillingFacts(driveId)),
  getUserSubscriptionTier: async (userId) => {
    const [{ db }, { eq }, { users }, { toPersonalSubscriptionTier }] = await Promise.all([
      import('@pagespace/db/db'),
      import('@pagespace/db/operators'),
      import('@pagespace/db/schema/auth'),
      import('../../billing/subscription-tiers'),
    ]);
    const user = await db.query.users.findFirst({
      where: eq(users.id, userId),
      columns: { subscriptionTier: true },
    });
    return toPersonalSubscriptionTier(user?.subscriptionTier);
  },
  getAgentAccessLevel: (agentPageId, targetPageId) =>
    import('../../permissions/agent-permissions').then((m) =>
      m.getAgentAccessLevel(agentPageId, targetPageId),
    ),
  isCodeExecutionEnabled,
  isHomeEnv: (ref) => import('../drive-envs/home-env').then((m) => m.isHomeEnvOfDrive(ref)),
  machineFundingRefusal,
  getDriveOrgPolicies: (driveId) =>
    import('../../organizations/policy-reader').then(async (m) => (await m.getDrivePolicies(driveId))?.policies ?? null),
};

const deny = (reason: CodeExecutionDenialReason): CanRunCodeResult => ({
  ok: false,
  reason,
});

async function authorizeAgent(
  agentPageId: string | undefined,
  driveId: string,
  deps: CanRunCodeDeps,
): Promise<CanRunCodeResult> {
  if (!agentPageId) return deny('no_agent_access');
  // Pass driveId as the target: getAgentAccessLevel resolves an id with no page
  // row to a drive (the drive-as-root-node fallback in agent-permissions.ts),
  // so this evaluates the agent's drive-level access.
  const access = await deps.getAgentAccessLevel(agentPageId, driveId);
  if (!access?.canEdit) return deny('no_agent_access');
  return { ok: true };
}

async function authorizeUser(
  actor: AccessActor,
  driveId: string,
  deps: CanRunCodeDeps,
): Promise<CanRunCodeResult> {
  const perms = await deps.getUserDrivePermissions(actor, driveId);
  if (!perms?.hasAccess) return deny('no_drive_access');
  // Edit access, not owner/admin (review #2326): the owner/admin gate was a
  // rollout-era restriction from when the whole surface was admin-only. Under
  // the open model the advertised entitlement is "every member of a paid
  // drive gets the sandbox" — MEMBER-role collaborators have canEdit and
  // pass; VIEWER-role members don't get to spend the payer's compute or
  // write in the shared workspace, exactly as they can't edit its pages.
  if (!perms.canEdit) return deny('insufficient_role');
  return { ok: true };
}

async function authorizeSandboxTierEligibility(
  userId: string,
  driveId: string | undefined,
  ownerId: string | undefined,
  envId: string | null | undefined,
  deps: CanRunCodeDeps,
  machineless = false,
): Promise<CanRunCodeResult> {
  // SEAT-9 (review #2761): a lapsed paying org is refused AS lapsed — not as a plan without sandboxes.
  let orgLapsed = false;
  const isOrgLapsed = deps.isOrgLapsed;
  const payerTier = await resolveSandboxPayerTier(
    { driveId: driveId ?? null, ownerId: ownerId ?? userId },
    {
      lookupDriveBillingFacts: deps.lookupDriveBillingFacts,
      getUserSubscriptionTier: deps.getUserSubscriptionTier,
      ...(isOrgLapsed
        ? {
            isOrgLapsed: async (orgId: string) => {
              orgLapsed = await isOrgLapsed(orgId);
              return orgLapsed;
            },
          }
        : {}),
    },
  );
  if (orgLapsed) return deny('org_lapsed');
  // WAL-9: an org drive's session runs on the org's tier and bills the org pool; whether the
  // pool can pay is the charge site's hold, not eligibility.
  if (isSandboxAvailable(payerTier)) return { ok: true };
  if (!isFreeHomeComputeEnabled()) return deny('tier_ineligible');
  if (machineless) return { ok: true };
  const homeEnv = Boolean(envId && driveId && deps.isHomeEnv && (await deps.isHomeEnv({ envId, driveId })));
  return homeEnv && isSandboxAvailable(payerTier, { homeEnv }) ? { ok: true } : deny('tier_ineligible');
}

/** Whether whoever pays for the machine can fund starting it: the drive's payer, or `userId` when there is no drive. */
async function authorizeFunding(userId: string, driveId: string | undefined, deps: CanRunCodeDeps): Promise<CanRunCodeResult> {
  let charge: ComputeCharge = { kind: 'user', userId };
  if (driveId) {
    const facts = await deps.lookupDriveBillingFacts(driveId);
    if (!facts) return deny('no_credits');
    charge = computeChargeFor(payerForDrive(facts), userId);
  }
  const refusal = deps.machineFundingRefusal ? await deps.machineFundingRefusal(charge) : 'no_credits';
  return refusal === null ? { ok: true } : deny(refusal);
}

/** POL-10: the org's cloud-sandbox switch, read live. */
async function authorizeOrgPolicy(driveId: string, deps: CanRunCodeDeps): Promise<CanRunCodeResult> {
  return sandboxDecision(await deps.getDriveOrgPolicies(driveId)).ok ? { ok: true } : deny('org_policy');
}

/**
 * The payer's half of {@link canRunCode}: the kill switch, whether the payer's plan covers this machine, and the
 * organization's cloud-sandbox policy. It says nothing about who is asking, or about credits, so it never permits a
 * start or a wake. Fail-closed like
 * `canRunCode`: a check that could not be made is `error`.
 */
export async function canPayerRunCode({
  driveId,
  envId,
  ownerId,
  deps = defaultDeps,
}: {
  driveId?: string;
  envId?: string | null;
  /** The payer when there is no drive. */
  ownerId: string;
  deps?: CanRunCodeDeps;
}): Promise<CanRunCodeResult> {
  try {
    if (!deps.isCodeExecutionEnabled()) return deny('kill_switch_off');
    const tierResult = await authorizeSandboxTierEligibility(ownerId, driveId, ownerId, envId, deps);
    return tierResult.ok && driveId ? await authorizeOrgPolicy(driveId, deps) : tierResult;
  } catch {
    return deny('error');
  }
}

export async function canRunCode(input: CanRunCodeInput): Promise<CanRunCodeResult> {
  const allowed = await authorizeRun(input);
  if (!allowed.ok || !input.startsMachine) return allowed;
  // Last, so that someone the run is refused to anyway never learns whether the payer has credits.
  try {
    return await authorizeFunding(input.ownerId ?? input.actor.userId, input.driveId, input.deps ?? defaultDeps);
  } catch {
    return deny('error');
  }
}

async function authorizeRun({
  actor,
  driveId,
  envId,
  ownerId,
  requestOrigin = 'user',
  agentPageId,
  machineless,
  deps = defaultDeps,
}: CanRunCodeInput): Promise<CanRunCodeResult> {
  try {
    if (!deps.isCodeExecutionEnabled()) return deny('kill_switch_off');

    const tierResult = await authorizeSandboxTierEligibility(actor.userId, driveId, ownerId, envId, deps, machineless);
    if (!tierResult.ok) return tierResult;

    // Drive-scoped checks are intentionally skipped when no driveId is present
    // (global context): the absence of a drive is a valid, expected state for the
    // global assistant, not an error. The entry point (resolveSandboxActorContext)
    // is the only layer that knows whether no-driveId is intentional, and it
    // enforces this via chatSource.type discrimination before reaching here.
    //
    // Agent-origin runs always require a drive context for proper authorization.
    // A consulted page agent invoked from the global assistant still sets
    // requestOrigin='agent'; without a driveId we cannot verify the agent's drive
    // access, so we deny rather than allow an unchecked agent escalation.
    if (!driveId) {
      if (requestOrigin === 'agent') return deny('no_agent_access');
      return { ok: true };
    }

    // The actor user must always clear the drive edit-access gate. For
    // agent-origin runs this is the rung that stops a view-only member
    // escalating through an agent that holds drive edit access.
    const userResult = await authorizeUser(actor, driveId, deps);
    if (!userResult.ok) return userResult;

    // After the access gate, so a caller with no access to the drive never learns its policy.
    const policyResult = await authorizeOrgPolicy(driveId, deps);
    if (!policyResult.ok) return policyResult;

    // Agent-origin runs additionally require the agent page itself to hold
    // drive edit access — both the actor and the agent must be entitled.
    return requestOrigin === 'agent'
      ? await authorizeAgent(agentPageId, driveId, deps)
      : userResult;
  } catch {
    return deny('error');
  }
}
