import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { canPayerRunCode, canRunCode, machineFundingRefusal, type CanRunCodeDeps } from '../can-run-code';
import type { DrivePermissionLevel } from '../../../permissions/permissions';
import type { PermissionLevel } from '../../../permissions/permissions';

const readSpendableCents = vi.hoisted(() => vi.fn());
vi.mock('../../../billing/credit-balance', () => ({ readSpendableCents }));
const resolveOwnCreditsPayer = vi.hoisted(() => vi.fn(async (input: { userId: string; tier: string }) => ({ payerId: input.userId, tier: input.tier, viaAgentOwner: false })));
vi.mock('../../../billing/agent-billing-owner', () => ({ resolveOwnCreditsPayer }));
const orgPoolRefusal = vi.hoisted(() => vi.fn());
vi.mock('../../../billing/credit-gate', () => ({ orgPoolRefusal }));
vi.mock('../../../billing/compute-gate', () => ({ resolveComputeChargeTier: async () => 'pro' }));

const ownerPerms: DrivePermissionLevel = {
  hasAccess: true,
  isOwner: true,
  isAdmin: false,
  isMember: false,
  canEdit: true,
};

const adminPerms: DrivePermissionLevel = {
  hasAccess: true,
  isOwner: false,
  isAdmin: true,
  isMember: true,
  canEdit: true,
};

const memberPerms: DrivePermissionLevel = {
  hasAccess: true,
  isOwner: false,
  isAdmin: false,
  isMember: true,
  canEdit: true,
};

// A VIEWER-role member: real drive access, no edit rights — the one
// membership shape the edit-access gate must still refuse (they can't spend
// the payer's compute any more than they can edit its pages).
const viewerPerms: DrivePermissionLevel = {
  hasAccess: true,
  isOwner: false,
  isAdmin: false,
  isMember: true,
  canEdit: false,
};

const agentEditPerms: PermissionLevel = {
  canView: true,
  canEdit: true,
  canShare: false,
  canDelete: false,
};

const agentViewOnlyPerms: PermissionLevel = {
  canView: true,
  canEdit: false,
  canShare: false,
  canDelete: false,
};

// Fully-permissive deps; individual tests override the single field under test
// so each test exercises exactly one denial path. Tier defaults to 'pro' (so
// the tier gate stays out of the way of tests exercising other gates), and
// `lookupDriveBillingFacts` defaults to a personal drive (its owner pays, on
// the stubbed tier), matching what most tests actually want to exercise.
function makeDeps(overrides: Partial<CanRunCodeDeps> = {}): CanRunCodeDeps {
  return {
    getUserDrivePermissions: async () => adminPerms,
    lookupDriveBillingFacts: async () => ({ ownerId: 'owner', orgId: null }),
    getUserSubscriptionTier: async () => 'pro',
    getAgentAccessLevel: async () => agentEditPerms,
    isCodeExecutionEnabled: () => true,
    getDriveOrgPolicies: async () => null,
    ...overrides,
  };
}

import { DEFAULT_ORG_POLICIES } from '../../../organizations/policies-core';
import { credentialActor } from '../../../permissions/access-actor';

describe('the org cloud-sandbox switch', () => {
  const policies = (cloudSandbox: boolean) => async () => ({ ...DEFAULT_ORG_POLICIES, cloudSandbox });

  it('POL-10 refuses a drive member when the org has cloud sandboxes off', async () => {
    const result = await canRunCode({ actor: credentialActor('u1', null), driveId: 'd1', deps: makeDeps({ getDriveOrgPolicies: policies(false) }) });
    expect(result).toEqual({ ok: false, reason: 'org_policy' });
  });

  it('POL-10 refuses an agent-origin run the same way', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null), driveId: 'd1', requestOrigin: 'agent', agentPageId: 'a1',
      deps: makeDeps({ getDriveOrgPolicies: policies(false) }),
    });
    expect(result).toEqual({ ok: false, reason: 'org_policy' });
  });

  it('POL-10 allows when the org leaves it on', async () => {
    const result = await canRunCode({ actor: credentialActor('u1', null), driveId: 'd1', deps: makeDeps({ getDriveOrgPolicies: policies(true) }) });
    expect(result.ok).toBe(true);
  });

  it('POL-10 a drive with no org is unrestricted', async () => {
    const result = await canRunCode({ actor: credentialActor('u1', null), driveId: 'd1', deps: makeDeps({ getDriveOrgPolicies: async () => null }) });
    expect(result.ok).toBe(true);
  });

  it('POL-10 a caller with no access to the drive is told about access, never about the policy', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null), driveId: 'd1',
      deps: makeDeps({ getUserDrivePermissions: async () => null, getDriveOrgPolicies: policies(false) }),
    });
    expect(result).toEqual({ ok: false, reason: 'no_drive_access' });
  });

  it('POL-10 a policy read that throws fails closed', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null), driveId: 'd1',
      deps: makeDeps({ getDriveOrgPolicies: async () => { throw new Error('db down'); } }),
    });
    expect(result.ok).toBe(false);
  });
});

describe('canRunCode', () => {
  it('given an admin drive member in cloud with the kill-switch on, should allow', async () => {
    const result = await canRunCode({ actor: credentialActor('u1', null), driveId: 'd1', deps: makeDeps() });
    expect(result.ok).toBe(true);
  });

  it('given a drive owner, should allow', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      driveId: 'd1',
      deps: makeDeps({ getUserDrivePermissions: async () => ownerPerms }),
    });
    expect(result.ok).toBe(true);
  });

  it('given the kill-switch off, should deny regardless of authorization', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      driveId: 'd1',
      deps: makeDeps({ isCodeExecutionEnabled: () => false }),
    });
    expect(result).toEqual({ ok: false, reason: 'kill_switch_off' });
  });

  it('given a user with no drive membership, should deny', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      driveId: 'd1',
      deps: makeDeps({ getUserDrivePermissions: async () => null }),
    });
    expect(result).toEqual({ ok: false, reason: 'no_drive_access' });
  });

  it('given a plain MEMBER-role collaborator, should allow — the advertised entitlement is every member of a paid drive (review #2326)', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      driveId: 'd1',
      deps: makeDeps({ getUserDrivePermissions: async () => memberPerms }),
    });
    expect(result.ok).toBe(true);
  });

  it('given a VIEWER-role member (no edit access), should deny', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      driveId: 'd1',
      deps: makeDeps({ getUserDrivePermissions: async () => viewerPerms }),
    });
    expect(result).toEqual({ ok: false, reason: 'insufficient_role' });
  });

  it('given a TENANT deployment and the seeded free-tier payer, should allow — the deployment is the entitlement', async () => {
    // The tenant seeder leaves `subscriptionTier` at the column default, so the
    // payer really is 'free' there; before deployment-mode-aware eligibility
    // this chokepoint denied every tenant sandbox outright.
    vi.stubEnv('DEPLOYMENT_MODE', 'tenant');
    try {
      const result = await canRunCode({
        actor: credentialActor('u1', null),
        driveId: 'd1',
        deps: makeDeps({ getUserSubscriptionTier: async () => 'free' }),
      });
      expect(result.ok).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('given onprem personal Free, should preserve capability and every authorization guard', async () => {
    vi.stubEnv('DEPLOYMENT_MODE', 'onprem');
    try {
      const run = (overrides: Partial<CanRunCodeDeps> = {}) => canRunCode({
        actor: credentialActor('u1', null), driveId: 'd1',
        deps: makeDeps({ getUserSubscriptionTier: async () => 'free', ...overrides }),
      });
      expect(await run()).toEqual({ ok: true });
      expect(await run({ isCodeExecutionEnabled: () => false })).toEqual({ ok: false, reason: 'kill_switch_off' });
      expect(await run({ getUserDrivePermissions: async () => null })).toEqual({ ok: false, reason: 'no_drive_access' });
      expect(await run({ getUserDrivePermissions: async () => viewerPerms })).toEqual({ ok: false, reason: 'insufficient_role' });
      expect(await run({ getDriveOrgPolicies: async () => ({ ...DEFAULT_ORG_POLICIES, cloudSandbox: false }) })).toEqual({ ok: false, reason: 'org_policy' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('given a free-tier payer, should deny with tier_ineligible', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      driveId: 'd1',
      deps: makeDeps({ getUserSubscriptionTier: async () => 'free' }),
    });
    expect(result).toEqual({ ok: false, reason: 'tier_ineligible' });
  });

  it('given a pro-tier payer, should allow', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      driveId: 'd1',
      deps: makeDeps({ getUserSubscriptionTier: async () => 'pro' }),
    });
    expect(result.ok).toBe(true);
  });

  it('given a free-tier ACTOR inside a drive owned by a pro-tier user, should allow — the PAYER (drive owner), not the actor, is checked', async () => {
    const result = await canRunCode({
      actor: credentialActor('free-actor', null),
      driveId: 'd1',
      deps: makeDeps({
        lookupDriveBillingFacts: async () => ({ ownerId: 'pro-owner', orgId: null }),
        getUserSubscriptionTier: async (userId) => (userId === 'pro-owner' ? 'pro' : 'free'),
      }),
    });
    expect(result.ok).toBe(true);
  });

  it('given a pro-tier ACTOR inside a drive owned by a free-tier user, should deny — the payer, not the actor, is checked', async () => {
    const result = await canRunCode({
      actor: credentialActor('pro-actor', null),
      driveId: 'd1',
      deps: makeDeps({
        lookupDriveBillingFacts: async () => ({ ownerId: 'free-owner', orgId: null }),
        getUserSubscriptionTier: async (userId) => (userId === 'free-owner' ? 'free' : 'pro'),
      }),
    });
    expect(result).toEqual({ ok: false, reason: 'tier_ineligible' });
  });

  it("WAL-9 (partial) given a drive that belongs to an ORG, should allow on the ORG's tier — even with a free-tier lead and actor, and without reading either's plan", async () => {
    const tierLookups: string[] = [];
    const result = await canRunCode({
      actor: credentialActor('free-actor', null),
      driveId: 'd1',
      deps: makeDeps({
        lookupDriveBillingFacts: async () => ({ ownerId: 'free-lead', orgId: 'org-northwind' }),
        getUserSubscriptionTier: async (userId) => {
          tierLookups.push(userId);
          return 'free';
        },
      }),
    });
    expect(result).toEqual({ ok: true });
    expect(tierLookups).toEqual([]);
  });

  it("SEAT-9 (partial) WAL-8 (partial) a LAPSED org's drive confers no tier: the sandbox is refused org_lapsed (not as a plan without sandboxes), whatever the lead's or actor's plan; paid again, it is allowed", async () => {
    const lapsed = { value: true };
    const deps = makeDeps({
      lookupDriveBillingFacts: async () => ({ ownerId: 'pro-lead', orgId: 'org-northwind' }),
      getUserSubscriptionTier: async () => 'pro',
      isOrgLapsed: async (orgId) => (orgId === 'org-northwind' ? lapsed.value : false),
    });
    expect(await canRunCode({ actor: credentialActor('pro-actor', null), driveId: 'd1', deps })).toEqual({ ok: false, reason: 'org_lapsed' });
    lapsed.value = false;
    expect(await canRunCode({ actor: credentialActor('pro-actor', null), driveId: 'd1', deps })).toEqual({ ok: true });
  });

  it('WAL-9 (partial) an ORG drive still enforces drive edit access — the org tier grants the machine, not the membership', async () => {
    const result = await canRunCode({
      actor: credentialActor('viewer', null),
      driveId: 'd1',
      deps: makeDeps({
        lookupDriveBillingFacts: async () => ({ ownerId: 'lead', orgId: 'org-northwind' }),
        getUserDrivePermissions: async () => ({ ...adminPerms, isAdmin: false, canEdit: false }),
      }),
    });
    expect(result).toEqual({ ok: false, reason: 'insufficient_role' });
  });

  it('given no driveId (global assistant) and a free-tier session owner, should deny with tier_ineligible', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      ownerId: 'u1',
      deps: makeDeps({ getUserSubscriptionTier: async () => 'free' }),
    });
    expect(result).toEqual({ ok: false, reason: 'tier_ineligible' });
  });

  it('given no driveId (global assistant) and a pro-tier session owner, should allow', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      ownerId: 'u1',
      deps: makeDeps({ getUserSubscriptionTier: async () => 'pro' }),
    });
    expect(result.ok).toBe(true);
  });

  it('given an agent actor with edit access, should allow', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      driveId: 'd1',
      requestOrigin: 'agent',
      agentPageId: 'agent1',
      deps: makeDeps(),
    });
    expect(result.ok).toBe(true);
  });

  it('given an agent actor whose triggering user is a VIEWER-role member, should deny on the user gate', async () => {
    // The rung that stops a view-only member escalating through an agent
    // that holds drive edit access.
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      driveId: 'd1',
      requestOrigin: 'agent',
      agentPageId: 'agent1',
      deps: makeDeps({ getUserDrivePermissions: async () => viewerPerms }),
    });
    expect(result).toEqual({ ok: false, reason: 'insufficient_role' });
  });

  it('given an agent actor whose triggering user has no drive membership, should deny on the user gate', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      driveId: 'd1',
      requestOrigin: 'agent',
      agentPageId: 'agent1',
      deps: makeDeps({ getUserDrivePermissions: async () => null }),
    });
    expect(result).toEqual({ ok: false, reason: 'no_drive_access' });
  });

  it('given an agent actor without a page id, should deny', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      driveId: 'd1',
      requestOrigin: 'agent',
      deps: makeDeps(),
    });
    expect(result).toEqual({ ok: false, reason: 'no_agent_access' });
  });

  it('given an agent actor with view-only access, should deny', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      driveId: 'd1',
      requestOrigin: 'agent',
      agentPageId: 'agent1',
      deps: makeDeps({ getAgentAccessLevel: async () => agentViewOnlyPerms }),
    });
    expect(result).toEqual({ ok: false, reason: 'no_agent_access' });
  });

  it('given no driveId and kill switch off, should deny with kill_switch_off', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      deps: makeDeps({ isCodeExecutionEnabled: () => false }),
    });
    expect(result).toEqual({ ok: false, reason: 'kill_switch_off' });
  });

  it('given no driveId and agent requestOrigin, should deny — agent-origin always requires a drive context', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      requestOrigin: 'agent',
      agentPageId: 'agent1',
      deps: makeDeps(),
    });
    expect(result).toEqual({ ok: false, reason: 'no_agent_access' });
  });

  it('given a permission lookup that throws, should fail closed without throwing', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      driveId: 'd1',
      deps: makeDeps({
        getUserDrivePermissions: async () => {
          throw new Error('db down');
        },
      }),
    });
    expect(result).toEqual({ ok: false, reason: 'error' });
  });

  it('given a tier lookup that throws, should fail closed without throwing', async () => {
    const result = await canRunCode({
      actor: credentialActor('u1', null),
      driveId: 'd1',
      deps: makeDeps({
        getUserSubscriptionTier: async () => {
          throw new Error('db down');
        },
      }),
    });
    expect(result).toEqual({ ok: false, reason: 'error' });
  });
});

describe("the Free plan's one machine: the payer's Home env", () => {
  beforeEach(() => vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', 'true'));
  afterEach(() => vi.unstubAllEnvs());
  const HOME = { envId: 'env-home', driveId: 'home-drive' };
  const isHomeEnv = vi.fn(async (ref: { envId: string; driveId: string }) => ref.envId === HOME.envId && ref.driveId === HOME.driveId);
  const run = (where: { envId?: string | null; driveId?: string }, overrides: Partial<CanRunCodeDeps> = {}) => canRunCode({
    actor: credentialActor('u1', null), ownerId: 'u1', ...where,
    deps: makeDeps({ getUserSubscriptionTier: async () => 'free', isHomeEnv, ...overrides }),
  });

  it('given a free payer in their Home env, should allow', async () => {
    expect(await run(HOME)).toEqual({ ok: true });
  });

  it.each([
    ['an ephemeral session in the Home drive', { driveId: HOME.driveId, envId: null }],
    ['another env in the Home drive', { driveId: HOME.driveId, envId: 'env-other' }],
    ['the Home env named against a different drive', { driveId: 'd2', envId: HOME.envId }],
    ['the Home env named with no drive', { envId: HOME.envId }],
  ])('given a free payer in %s, should deny with tier_ineligible', async (_where, where) => {
    expect(await run(where)).toEqual({ ok: false, reason: 'tier_ineligible' });
  });

  it('should still enforce the kill switch and drive access inside Home', async () => {
    expect(await run(HOME, { isCodeExecutionEnabled: () => false })).toEqual({ ok: false, reason: 'kill_switch_off' });
    expect(await run(HOME, { getUserDrivePermissions: async () => null })).toEqual({ ok: false, reason: 'no_drive_access' });
  });

  it.each([undefined, 'false'])('given the operator switch %j, should deny Free in Home without reading the env, and leave Pro running', async (value) => {
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', value);
    isHomeEnv.mockClear();
    expect(await run(HOME)).toEqual({ ok: false, reason: 'tier_ineligible' });
    expect(isHomeEnv).not.toHaveBeenCalled();
    expect(await run(HOME, { getUserSubscriptionTier: async () => 'pro' })).toEqual({ ok: true });
  });

  describe('starting or waking the machine', () => {
    const start = (overrides: Partial<CanRunCodeDeps>) => canRunCode({
      actor: credentialActor('u1', null), ownerId: 'u1', ...HOME, startsMachine: true,
      deps: makeDeps({
        getUserSubscriptionTier: async () => 'free', isHomeEnv,
        lookupDriveBillingFacts: async () => ({ ownerId: 'payer-1', orgId: null }), ...overrides,
      }),
    });

    const org = { lookupDriveBillingFacts: async () => ({ ownerId: 'lead-1', orgId: 'org-1' }), isOrgLapsed: async () => false };

    it.each([
      ['a Free payer', {}, { kind: 'user', userId: 'payer-1' }, 'no_credits'],
      ['a Pro payer', { getUserSubscriptionTier: async () => 'pro' as const }, { kind: 'user', userId: 'payer-1' }, 'no_credits'],
      ['an organization', org, { kind: 'org', orgId: 'org-1' }, 'org_wallet_paused'],
    ] as const)('given %s, should ask whether they can fund the machine, and refuse with the reason when they cannot', async (_who, payer, charge, reason) => {
      const refusal = vi.fn(async () => reason);
      expect(await start({ ...payer, machineFundingRefusal: refusal })).toEqual({ ok: false, reason });
      expect(refusal).toHaveBeenCalledWith(expect.objectContaining(charge));
      expect(await start({ ...payer, machineFundingRefusal: async () => null })).toEqual({ ok: true });
    });

    it('given no drive, should ask about the owner of the session', async () => {
      const refusal = vi.fn(async () => null);
      const deps = makeDeps({ machineFundingRefusal: refusal });
      expect(await canRunCode({ actor: credentialActor('u1', null), ownerId: 'owner-1', startsMachine: true, deps })).toEqual({ ok: true });
      expect(refusal).toHaveBeenCalledWith({ kind: 'user', userId: 'owner-1' });
    });

    // The default floor is 25 cents and a machine holds 2.
    it.each([[0, false], [20, false], [27, false], [28, true], [500, true]])(
      'given %i spendable cents, should answer %j, as the meter would', async (cents, allowed) => {
        readSpendableCents.mockResolvedValue(cents);
        expect(await machineFundingRefusal({ kind: 'user', userId: 'u1' })).toBe(allowed ? null : 'no_credits');
        expect(readSpendableCents).toHaveBeenCalledWith('u1', 'pro');
      });

    it("given a claimed agent, should ask its owner's balance at the owner's plan", async () => {
      resolveOwnCreditsPayer.mockResolvedValueOnce({ payerId: 'owner-1', tier: 'business', viaAgentOwner: true });
      readSpendableCents.mockResolvedValue(500);
      expect(await machineFundingRefusal({ kind: 'user', userId: 'agent-1' })).toBeNull();
      expect(readSpendableCents).toHaveBeenLastCalledWith('owner-1', 'business');
    });

    it("should answer an org charge from the org's pool, not from a person", async () => {
      readSpendableCents.mockClear();
      orgPoolRefusal.mockResolvedValue('org_wallet_paused');
      expect(await machineFundingRefusal({ kind: 'org', orgId: 'org-1', userId: 'u1' })).toBe('org_wallet_paused');
      expect(orgPoolRefusal).toHaveBeenCalledWith('org-1');
      expect(readSpendableCents).not.toHaveBeenCalled();
    });

    it('should refuse when the balance cannot be read', async () => {
      expect(await start({ machineFundingRefusal: undefined })).toEqual({ ok: false, reason: 'no_credits' });
      expect(await start({ machineFundingRefusal: async () => { throw new Error('db down'); } })).toEqual({ ok: false, reason: 'error' });
    });

    it('should not ask for a call that starts nothing, or for someone refused anyway', async () => {
      const fund = vi.fn(async () => 'no_credits' as const);
      expect(await run(HOME, { machineFundingRefusal: fund })).toEqual({ ok: true });
      expect(await start({ machineFundingRefusal: fund, getUserDrivePermissions: async () => null })).toEqual({ ok: false, reason: 'no_drive_access' });
      expect(fund).not.toHaveBeenCalled();
    });
  });

  describe("the organization's cloud-sandbox policy, asked of the payer", () => {
    const ask = (driveId: string | undefined, allowed: boolean) =>
      canPayerRunCode({ driveId, ownerId: 'u1', deps: makeDeps({ getDriveOrgPolicies: async () => ({ ...DEFAULT_ORG_POLICIES, cloudSandbox: allowed }) }) });

    it('should refuse a drive whose organization switched sandboxes off, and nothing else', async () => {
      expect(await ask('d1', false)).toEqual({ ok: false, reason: 'org_policy' });
      expect(await ask('d1', true)).toEqual({ ok: true });
      expect(await ask(undefined, false)).toEqual({ ok: true });
    });
  });

  it('should fail closed when the env row cannot be read', async () => {
    expect(await run(HOME, { isHomeEnv: async () => { throw new Error('db down'); } })).toEqual({ ok: false, reason: 'error' });
  });

  it('given a payer whose plan covers every machine, should not read the env', async () => {
    isHomeEnv.mockClear();
    expect(await run(HOME, { getUserSubscriptionTier: async () => 'pro' })).toEqual({ ok: true });
    expect(isHomeEnv).not.toHaveBeenCalled();
  });
});

describe('a call that runs on no machine (an API-only GitHub tool)', () => {
  beforeEach(() => vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', 'true'));
  afterEach(() => vi.unstubAllEnvs());
  const call = (overrides: Partial<CanRunCodeDeps> = {}, input: Partial<Parameters<typeof canRunCode>[0]> = {}) => canRunCode({
    actor: credentialActor('u1', null), ownerId: 'u1', driveId: 'd1', machineless: true, ...input,
    deps: makeDeps({ getUserSubscriptionTier: async () => 'free', ...overrides }),
  });

  it('given a Free payer whose plan includes Home, should allow without naming an env', async () => {
    const isHomeEnv = vi.fn(async () => false);
    expect(await call({ isHomeEnv })).toEqual({ ok: true });
    expect(isHomeEnv).not.toHaveBeenCalled();
  });

  it('given a Free payer whose plan includes no machine, should still deny on the plan', async () => {
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', undefined);
    expect(await call()).toEqual({ ok: false, reason: 'tier_ineligible' });
  });

  it.each<[string, Partial<CanRunCodeDeps>, Partial<Parameters<typeof canRunCode>[0]>, string]>([
    ['the kill switch off', { isCodeExecutionEnabled: () => false }, {}, 'kill_switch_off'],
    ['no access to the drive', { getUserDrivePermissions: async () => null }, {}, 'no_drive_access'],
    ['a viewer', { getUserDrivePermissions: async () => viewerPerms }, {}, 'insufficient_role'],
    ['a view-only agent', { getAgentAccessLevel: async () => agentViewOnlyPerms }, { requestOrigin: 'agent', agentPageId: 'agent-1' }, 'no_agent_access'],
    ['a lapsed organization', { lookupDriveBillingFacts: async () => ({ ownerId: 'lead-1', orgId: 'org-1' }), isOrgLapsed: async () => true }, {}, 'org_lapsed'],
  ])('given %s, should deny exactly as a run would', async (_who, deps, input, reason) => {
    expect(await call(deps, input)).toEqual({ ok: false, reason });
  });
});
