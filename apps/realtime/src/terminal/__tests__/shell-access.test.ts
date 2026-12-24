import { describe, it } from 'vitest';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { assert } from './riteway';
import type { SpriteInstanceLike } from '@pagespace/lib/services/sandbox/sandbox-client/sprites';
import type { ShellDTO } from '@pagespace/lib/agent-workspaces/shells-contract';
import { buildShellCheckAuth, localShellRefusal, shellSandboxFailureReason, type ShellCheckAuthDeps } from '../shell-access';

// A minimal, identity-carrying stand-in for a real Sprite instance — the access
// layer only ever passes it through, never calls it.
const fakeSprite = { name: 'sprite-under-test' } as unknown as SpriteInstanceLike;

const shellRow: ShellDTO = {
  shellId: 'shl-1',
  workspaceId: 'conv-1',
  ownerId: 'owner-1',
  name: 'shell',
  agentType: 'shell',
  command: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const sessionSubject = { workspaceId: 'ses-1', ownerId: 'owner-1', driveId: 'drive-1' };

type DepCalls = {
  checkSessionAccess: number;
  resolvePayer: number;
  ensureSessionSandbox: number;
  getSprite: number;
  getUser: number;
};

/** Default deps whose read functions COUNT their own invocations, so a
 * short-circuit test can assert "this seam was never touched" via `calls`
 * without defining a never-called override arrow. Overrides replace a default
 * entirely. */
function buildDeps(overrides: Partial<ShellCheckAuthDeps> = {}): {
  deps: ShellCheckAuthDeps;
  calls: DepCalls;
} {
  const calls: DepCalls = { checkSessionAccess: 0, resolvePayer: 0, ensureSessionSandbox: 0, getSprite: 0, getUser: 0 };
  const base: ShellCheckAuthDeps = {
    resolveShell: async () => ({ ok: true, shell: shellRow, cwd: '/home/user', spriteExecId: null }),
    checkSessionAccess: async () => {
      calls.checkSessionAccess += 1;
      return { allowed: true, session: sessionSubject, envId: null };
    },
    gateLocalEnv: async () => ({ ok: true }),
    resolvePayer: async () => {
      calls.resolvePayer += 1;
      return { charge: { kind: 'user' as const, userId: 'payer-1' }, driveId: 'drive-1' };
    },
    getUser: async () => {
      calls.getUser += 1;
      return { subscriptionTier: 'pro', email: 'a@b.c' };
    },
    resolveActorEmail: async (email) => email ?? '',
    isOrgLapsed: async () => false,
    resolveHomeEnvId: async () => undefined,
    acquireSlot: () => true,
    releaseSlot: () => {},
    ensureSessionSandbox: async () => {
      calls.ensureSessionSandbox += 1;
      return { ok: true, sandboxId: 'sbx-1' };
    },
    getSprite: async () => {
      calls.getSprite += 1;
      return fakeSprite;
    },
    writeAudit: () => {},
    buildSessionKey: ({ shellId }) => `shell:${shellId}`,
    logDenied: () => {},
    logSandboxLookupFailed: () => {},
  };
  return { deps: { ...base, ...overrides }, calls };
}

describe('buildShellCheckAuth — access half', () => {
  it('denies with not_found when the shell row is gone, WITHOUT deciding session access (so the 60s re-auth tick notices a killed shell)', async () => {
    const denials: string[] = [];
    const { deps, calls } = buildDeps({
      resolveShell: async () => ({ ok: false, reason: 'not_found' }),
      logDenied: (reason) => {
        denials.push(reason);
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    const result = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'ghost' });

    assert({
      given: 'a shellId whose row no longer exists',
      should: 'deny with not_found without deciding access or touching a Sprite',
      actual: { result, denials, accessCalls: calls.checkSessionAccess, spriteCalls: calls.getSprite },
      expected: { result: { ok: false, reason: 'not_found' }, denials: ['not_found'], accessCalls: 0, spriteCalls: 0 },
    });
  });

  it('denies with the session access decision reason verbatim (the ONE shared decision, not a re-implementation)', async () => {
    const denials: string[] = [];
    const { deps, calls } = buildDeps({
      checkSessionAccess: async () => ({ allowed: false, reason: 'code_execution_denied' }),
      logDenied: (reason) => {
        denials.push(reason);
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    const result = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });

    assert({
      given: 'a session access denial from the shared decider',
      should: 'surface that denial reason verbatim, without provisioning or reading a Sprite',
      actual: { result, denials, ensureCalls: calls.ensureSessionSandbox, spriteCalls: calls.getSprite },
      expected: {
        result: { ok: false, reason: 'code_execution_denied' },
        denials: ['code_execution_denied'],
        ensureCalls: 0,
        spriteCalls: 0,
      },
    });
  });

  it('decides access against the session the SHELL ROW names — never a session id a client claims', async () => {
    const decidedAgainst: string[] = [];
    const { deps } = buildDeps({
      checkSessionAccess: async ({ workspaceId }) => {
        decidedAgainst.push(workspaceId);
        return { allowed: true, session: sessionSubject, envId: null };
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });

    assert({
      given: 'a connect addressed by shellId alone',
      should: "authorize against the resolved row's own workspaceId",
      actual: decidedAgainst,
      expected: ['conv-1'],
    });
  });

  it('performs ZERO sandbox work and writes NO audit row when the caller never resolves the sandbox (the reattach path)', async () => {
    const audits: string[] = [];
    const { deps, calls } = buildDeps({
      writeAudit: ({ command }) => {
        audits.push(command);
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    // Exactly what onConnect does when it finds a live in-memory session: it
    // authorizes, takes the sessionKey, and never calls resolveSandbox.
    const auth = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });

    assert({
      given: 'an authorized connect whose caller reattaches instead of creating',
      should: 'authorize with a session key while provisioning nothing and writing no audit row',
      actual: {
        ok: auth.ok,
        sessionKey: auth.ok ? auth.sessionKey : null,
        ensureCalls: calls.ensureSessionSandbox,
        spriteCalls: calls.getSprite,
        audits,
      },
      expected: { ok: true, sessionKey: 'shell:shl-1', ensureCalls: 0, spriteCalls: 0, audits: [] },
    });
  });

  it('returns the access verdict (session key + payer + billing drive) on the happy path', async () => {
    const { deps } = buildDeps();
    const checkAuth = buildShellCheckAuth(deps);

    const result = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });

    assert({
      given: 'a fully-authorized connect',
      should: 'return ok with the session key, payer and billing drive, plus a sandbox resolver to call lazily',
      actual: result.ok
        ? {
            ok: result.ok,
            sessionKey: result.sessionKey,
            charge: result.charge,
            driveId: result.driveId,
            resolver: typeof result.resolveSandbox,
          }
        : result,
      expected: { ok: true, sessionKey: 'shell:shl-1', charge: { kind: 'user', userId: 'payer-1' }, driveId: 'drive-1', resolver: 'function' },
    });
  });

  it('WAL-9 (partial) a session whose drive cannot be resolved has no payer: the shell is refused payer_unresolved, no slot taken, never billed to the session owner', async () => {
    let slots = 0;
    const { deps } = buildDeps({
      resolvePayer: async () => null,
      acquireSlot: () => {
        slots += 1;
        return true;
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    const result = await checkAuth({ actor: credentialActor('member-ana', null), shellId: 'shl-1' });

    assert({
      given: 'a drive session whose drive vanished mid-delete',
      should: 'refuse by name and take no slot',
      actual: { result, slots },
      expected: { result: { ok: false, reason: 'payer_unresolved' }, slots: 0 },
    });
  });

  it("WAL-9 (partial) an org-drive session carries the org charge and takes the slot on the ORG's tier — a free-tier requester is not refused", async () => {
    const tiers: string[] = [];
    const orgCharge = { kind: 'org' as const, orgId: 'org-northwind', userId: 'session-owner-1' };
    const { deps } = buildDeps({
      resolvePayer: async () => ({ charge: orgCharge, driveId: 'drive-1' }),
      getUser: async () => ({ subscriptionTier: 'free', email: null }),
      acquireSlot: ({ tier }) => {
        tiers.push(tier);
        return true;
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    const result = await checkAuth({ actor: credentialActor('free-requester', null), shellId: 'shl-1' });
    if (!result.ok) throw new Error(`expected allow, got ${result.reason}`);
    await result.resolveSandbox();

    assert({
      given: 'a session whose drive belongs to an org, opened by a free-tier member',
      should: 'carry the org charge and reserve the slot on the org tier',
      actual: { charge: result.charge, tiers },
      expected: { charge: orgCharge, tiers: ['business'] },
    });
  });

  it('WAL-2 (partial) review #2760 P1: the payer is resolved for the REQUESTER — the person opening the shell runs its compute, so their cap binds, never the session owner\'s', async () => {
    const asked: Array<{ ownerId: string; actorId: string }> = [];
    const { deps } = buildDeps({
      resolvePayer: async (session, actorId) => {
        asked.push({ ownerId: session.ownerId, actorId });
        return { charge: { kind: 'org' as const, orgId: 'org-northwind', userId: actorId }, driveId: 'drive-1' };
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    const result = await checkAuth({ actor: credentialActor('ben-drive-mate', null), shellId: 'shl-1' });
    if (!result.ok) throw new Error(`expected allow, got ${result.reason}`);

    assert({
      given: 'a drive-mate opening a shell in a session someone else owns',
      should: 'resolve and record the charge under the drive-mate, the window\'s actor',
      actual: { asked, actorId: result.actorId, charged: result.charge },
      expected: {
        asked: [{ ownerId: sessionSubject.ownerId, actorId: 'ben-drive-mate' }],
        actorId: 'ben-drive-mate',
        charged: { kind: 'org', orgId: 'org-northwind', userId: 'ben-drive-mate' },
      },
    });
  });

  it('refuses a non-owner on a LOCAL environment in the access half, so a warm reattach and the re-auth tick enforce [D-6] too', async () => {
    const denials: string[] = [];
    const gated: Array<{ userId: string; envId: string }> = [];
    const { deps, calls } = buildDeps({
      checkSessionAccess: async () => ({ allowed: true, session: sessionSubject, envId: 'env-laptop' }),
      gateLocalEnv: async ({ requester, envId }) => {
        gated.push({ userId: requester.userId, envId });
        return requester.userId === 'owner-1' ? { ok: true } : { ok: false, reason: 'local_owner_only' };
      },
      logDenied: (reason) => {
        denials.push(reason);
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    const memberResult = await checkAuth({ actor: credentialActor('drive-mate', null), shellId: 'shl-1' });
    const ownerResult = await checkAuth({ actor: credentialActor('owner-1', null), shellId: 'shl-1' });

    assert({
      given: 'a session bound to a local environment, a drive member allowed to run code, and the machine owner',
      should: 'deny the member before any payer lookup and allow the owner',
      actual: { member: memberResult, ownerOk: ownerResult.ok, gated, denials, payerCalls: calls.resolvePayer },
      expected: {
        member: { ok: false, reason: 'local_owner_only' },
        ownerOk: true,
        gated: [
          { userId: 'drive-mate', envId: 'env-laptop' },
          { userId: 'owner-1', envId: 'env-laptop' },
        ],
        denials: ['local_owner_only'],
        payerCalls: 1,
      },
    });
  });

  it('never consults the local-environment gate for a session that is not bound to an environment', async () => {
    let gateCalls = 0;
    const { deps } = buildDeps({
      gateLocalEnv: async () => {
        gateCalls += 1;
        return { ok: false, reason: 'local_refused' };
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    const result = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });

    assert({
      given: 'a session with no environment',
      should: 'authorize on the session decision alone',
      actual: { ok: result.ok, gateCalls },
      expected: { ok: true, gateCalls: 0 },
    });
  });

  it('surfaces a null driveId (a global-assistant session) so billing attributes to the owner', async () => {
    const { deps } = buildDeps({
      checkSessionAccess: async () => ({
        allowed: true,
        session: { workspaceId: 'ses-1', ownerId: 'owner-1', driveId: null },
        envId: null,
      }),
      resolvePayer: async () => ({ charge: { kind: 'user' as const, userId: 'owner-1' }, driveId: null }),
    });
    const checkAuth = buildShellCheckAuth(deps);

    const result = await checkAuth({ actor: credentialActor('owner-1', null), shellId: 'shl-1' });

    assert({
      given: 'a global-assistant session (no agent page)',
      should: 'authorize with a null billing drive and the owner as payer',
      actual: result.ok ? { driveId: result.driveId, charge: result.charge } : result,
      expected: { driveId: null, charge: { kind: 'user', userId: 'owner-1' } },
    });
  });

  it('defaults the tier to free and the actor email to empty when the user row is absent', async () => {
    let acquiredTier: string | undefined;
    let emailInput: string | null | undefined = 'unset';
    const { deps } = buildDeps({
      getUser: async () => undefined,
      acquireSlot: ({ tier }) => {
        acquiredTier = tier;
        return true;
      },
      resolveActorEmail: async (email) => {
        emailInput = email;
        return email ?? '';
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    const result = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });
    // The tier is only consulted where the slot is actually reserved — the
    // create path — so drive the thunk to observe it.
    if (result.ok) await result.resolveSandbox();

    assert({
      given: 'an authorized connect whose user row is missing',
      should: "still authorize, defaulting tier to 'free' and email to undefined→''",
      actual: { ok: result.ok, acquiredTier, emailInput },
      expected: { ok: true, acquiredTier: 'free', emailInput: undefined },
    });
  });

  it('SEAT-9 (partial) WAL-8 (partial) an org charge reserves the slot at the ORG tier while paid, and at free while the org is LAPSED (review #2761)', async () => {
    const tiers: string[] = [];
    const lapsed = { value: false };
    const asked: string[] = [];
    const { deps } = buildDeps({
      resolvePayer: async () => ({ charge: { kind: 'org' as const, orgId: 'org-northwind', userId: 'u-1' }, driveId: 'drive-1' }),
      isOrgLapsed: async (orgId) => {
        asked.push(orgId);
        return lapsed.value;
      },
      acquireSlot: ({ tier }) => {
        tiers.push(tier);
        return true;
      },
    });
    const checkAuth = buildShellCheckAuth(deps);
    for (const value of [false, true]) {
      lapsed.value = value;
      const result = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });
      if (result.ok) await result.resolveSandbox();
    }
    assert({
      given: 'an org-drive shell, first while the org is paid, then while it is lapsed',
      should: 'ask the org status and reserve at business, then at free',
      actual: { tiers, asked },
      expected: { tiers: ['business', 'free'], asked: ['org-northwind', 'org-northwind'] },
    });
  });

  it("reserves the slot with the PAYER's tier, not the requester's (review #2326)", async () => {
    // A free-tier collaborator opening a shell in a Pro-owned drive runs on
    // the drive owner's plan: `acquireSlot` refuses free-tier outright, so
    // handing it the requester's own tier would deny the very access the
    // payer-based sandbox eligibility just granted. The slot is still counted
    // against the REQUESTER — per-actor accounting, payer-based entitlement.
    let acquired: { userId: string; tier: string } | undefined;
    const { deps } = buildDeps({
      getUser: async (id) =>
        id === 'payer-1'
          ? { subscriptionTier: 'pro', email: 'payer@d.e' }
          : { subscriptionTier: 'free', email: 'actor@d.e' },
      acquireSlot: ({ userId, tier }) => {
        acquired = { userId, tier };
        return true;
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    const result = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });
    if (result.ok) await result.resolveSandbox();

    assert({
      given: 'a free-tier requester whose session payer is Pro',
      should: "acquire the slot for the requester at the payer's tier",
      actual: acquired,
      expected: { userId: 'u-1', tier: 'pro' },
    });
  });

  it("tells the slot when a free payer's terminal is in their Home env", async () => {
    const seen: unknown[] = [];
    const { deps } = buildDeps({
      checkSessionAccess: async () => ({ allowed: true, session: sessionSubject, envId: 'env-home' }),
      getUser: async () => ({ subscriptionTier: 'free', email: 'a@b.c' }),
      resolveHomeEnvId: async (run) => { seen.push(run); return run.envId ?? undefined; },
      acquireSlot: ({ homeEnv }) => { seen.push(homeEnv); return homeEnv; },
    });
    const result = await buildShellCheckAuth(deps)({ actor: credentialActor('u-1', null), shellId: 'shl-1' });
    const opened = result.ok ? await result.resolveSandbox() : result;

    assert({
      given: 'a free payer opening a terminal in Home',
      should: 'ask about that env on that tier, and grant the slot',
      actual: { ok: opened.ok, seen },
      expected: { ok: true, seen: [{ tier: 'free', envId: 'env-home', driveId: sessionSubject.driveId }, true] },
    });
  });

  it('audits with the REQUESTER’s email even when the payer is someone else', async () => {
    let auditedEmail: string | undefined;
    const { deps } = buildDeps({
      getUser: async (id) =>
        id === 'payer-1'
          ? { subscriptionTier: 'pro', email: 'payer@d.e' }
          : { subscriptionTier: 'free', email: 'actor@d.e' },
      writeAudit: ({ actorEmail }) => {
        auditedEmail = actorEmail;
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    const result = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });
    if (result.ok) await result.resolveSandbox();

    assert({
      given: 'a payer distinct from the requester',
      should: "write the audit row with the requester's own email",
      actual: auditedEmail,
      expected: 'actor@d.e',
    });
  });
});

describe('buildShellCheckAuth — resolveSandbox thunk', () => {
  it('given a session bound to a LOCAL environment (M2), should resolve a local backend — no Sprite looked up — keeping the slot and the audit', async () => {
    const audits: unknown[] = [];
    const { deps, calls } = buildDeps({
      ensureSessionSandbox: async () => {
        calls.ensureSessionSandbox += 1;
        return { ok: true, sandboxId: 'local-env:env-9' };
      },
      writeAudit: (row) => void audits.push(row),
    });
    const auth = await buildShellCheckAuth(deps)({ actor: credentialActor('u-1', null), shellId: 'shl-1' });
    const sandbox = auth.ok ? await auth.resolveSandbox() : auth;
    assert({
      given: 'the shared ensure answering with a local environment\'s address',
      should: 'hand back a local backend for that env, never read a Sprite, and still audit the launch',
      actual: { backend: sandbox.ok ? (sandbox as { backend?: string }).backend : null, envId: sandbox.ok ? (sandbox as { envId?: string }).envId : null, spriteCalls: calls.getSprite, audits: audits.length },
      expected: { backend: 'local', envId: 'env-9', spriteCalls: 0, audits: 1 },
    });
  });

  it('AUTHORIZES a connect whose concurrency slots are all consumed, so long as the caller does not create a PTY', async () => {
    // The regression this guards (inherited from the predecessor): the slot
    // used to be reserved by the access check itself. A free-tier user
    // (limit 1) whose ONE live session already held the only slot therefore
    // could not tab back to it, and the 60s re-auth tick read the same denial
    // as a revoked authorization and tore the live session down. Neither path
    // starts a PTY, so neither may depend on a free slot.
    let acquires = 0;
    const { deps } = buildDeps({
      acquireSlot: () => {
        acquires += 1;
        return false; // every slot is taken — by this user's own live session
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    const auth = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });

    assert({
      given: 'a reattach/re-auth check by a user with no free concurrency slot',
      should: 'still authorize, and never even attempt to reserve a slot',
      actual: { ok: auth.ok, sessionKey: auth.ok ? auth.sessionKey : null, acquires },
      expected: { ok: true, sessionKey: 'shell:shl-1', acquires: 0 },
    });
  });

  it('denies with concurrency_limit and provisions nothing when the slot is exhausted on the CREATE path', async () => {
    const { deps, calls } = buildDeps({ acquireSlot: () => false });
    const checkAuth = buildShellCheckAuth(deps);

    const auth = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });
    const result = auth.ok ? await auth.resolveSandbox() : auth;

    assert({
      given: 'an exhausted concurrency slot on a connect that must create a fresh PTY',
      should: 'deny with concurrency_limit without provisioning or reading a Sprite',
      actual: { result, ensureCalls: calls.ensureSessionSandbox, spriteCalls: calls.getSprite },
      expected: { result: { ok: false, reason: 'concurrency_limit' }, ensureCalls: 0, spriteCalls: 0 },
    });
  });

  it('resolves the full sandbox (sprite + launch spec + cwd) when the cold path calls resolveSandbox', async () => {
    const { deps } = buildDeps();
    const checkAuth = buildShellCheckAuth(deps);

    const auth = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });
    const sandbox = auth.ok ? await auth.resolveSandbox() : auth;

    assert({
      given: 'an authorized connect whose caller must create a fresh PTY',
      should: 'ensure the session sandbox and hand back the sprite, cwd and launch spec',
      actual: sandbox.ok
        ? {
            ok: sandbox.ok,
            shellId: sandbox.shellId,
            workspaceId: sandbox.workspaceId,
            sandboxId: sandbox.sandboxId,
            cwd: sandbox.cwd,
            sprite: sandbox.sprite,
            command: sandbox.command,
            args: sandbox.args,
            commandOverride: sandbox.commandOverride,
            spriteExecId: sandbox.spriteExecId,
          }
        : sandbox,
      expected: {
        ok: true,
        shellId: 'shl-1',
        workspaceId: 'conv-1',
        sandboxId: 'sbx-1',
        cwd: '/home/user',
        sprite: fakeSprite,
        command: 'shell',
        args: [],
        commandOverride: null,
        spriteExecId: null,
      },
    });
  });

  it('reads the Sprite exactly once per cold resolution', async () => {
    const { deps, calls } = buildDeps();
    const checkAuth = buildShellCheckAuth(deps);

    const auth = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });
    if (auth.ok) await auth.resolveSandbox();

    assert({
      given: 'a successful cold sandbox resolution',
      should: 'read the Sprite exactly once',
      actual: calls.getSprite,
      expected: 1,
    });
  });

  it('surfaces a per-shell command override as commandOverride while launching the agent type command', async () => {
    const { deps } = buildDeps({
      resolveShell: async () => ({
        ok: true,
        shell: { ...shellRow, command: 'htop --tree' },
        cwd: '/home/user',
        spriteExecId: 'sess-1',
      }),
    });
    const checkAuth = buildShellCheckAuth(deps);

    const auth = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });
    const sandbox = auth.ok ? await auth.resolveSandbox() : auth;

    assert({
      given: 'a resolved row with a command override and a persisted stream session id',
      should: 'expose the override plus the agentType launch command and the stored id',
      actual: sandbox.ok
        ? { command: sandbox.command, commandOverride: sandbox.commandOverride, spriteExecId: sandbox.spriteExecId }
        : sandbox,
      expected: { command: 'shell', commandOverride: 'htop --tree', spriteExecId: 'sess-1' },
    });
  });

  it('releases the slot and logs a plain denial when the shared provisioner refuses', async () => {
    let releases = 0;
    const denials: string[] = [];
    const { deps, calls } = buildDeps({
      releaseSlot: () => {
        releases += 1;
      },
      ensureSessionSandbox: async () => ({ ok: false, reason: 'egress_denied' }),
      logDenied: (reason) => {
        denials.push(reason);
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    const auth = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });
    const result = auth.ok ? await auth.resolveSandbox() : auth;

    assert({
      given: 'a shared-provisioner denial (egress_denied) after the slot was reserved',
      should: 'release the slot, log the denial, return the reason, and never read a Sprite',
      actual: { result, releases, denials, spriteCalls: calls.getSprite },
      expected: {
        result: { ok: false, reason: 'egress_denied' },
        releases: 1,
        denials: ['egress_denied'],
        spriteCalls: 0,
      },
    });
  });

  it('releases the slot and routes a vanished Sprite to the sandbox-lookup logger (with sandboxId)', async () => {
    let releases = 0;
    const sandboxLookupFailures: Array<Record<string, unknown>> = [];
    const denials: string[] = [];
    const { deps } = buildDeps({
      releaseSlot: () => {
        releases += 1;
      },
      getSprite: async () => {
        throw new Error('sprite vanished');
      },
      logSandboxLookupFailed: (ctx) => {
        sandboxLookupFailures.push(ctx);
      },
      logDenied: (reason) => {
        denials.push(reason);
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    const auth = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });
    const result = auth.ok ? await auth.resolveSandbox() : auth;

    assert({
      given: 'a getSprite that throws (vanished Sprite) after the slot was reserved',
      should: 'release the slot and log via logSandboxLookupFailed with the sandboxId, NOT logDenied',
      actual: { result, releases, sandboxLookupFailures, denials },
      expected: {
        result: { ok: false, reason: 'provision_failed', sandboxId: 'sbx-1' },
        releases: 1,
        sandboxLookupFailures: [{ userId: 'u-1', sandboxId: 'sbx-1' }],
        denials: [],
      },
    });
  });

  it('releases the reserved slot and re-throws when the shared provisioner REJECTS', async () => {
    let releases = 0;
    const boom = new Error('db blip during ensureAgentSessionSandbox');
    const { deps } = buildDeps({
      releaseSlot: () => {
        releases += 1;
      },
      ensureSessionSandbox: async () => {
        throw boom;
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    let thrown: unknown;
    try {
      const auth = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });
      if (auth.ok) await auth.resolveSandbox();
    } catch (error) {
      thrown = error;
    }

    assert({
      given: 'an ensureSessionSandbox that rejects after the slot was reserved',
      should: 'release the slot and propagate the original error (unchanged socket surface)',
      actual: { releases, thrown },
      expected: { releases: 1, thrown: boom },
    });
  });

  it('surfaces releaseSlot on the RESOLVED sandbox (the only path that reserves one)', async () => {
    let releases = 0;
    const { deps } = buildDeps({
      releaseSlot: () => {
        releases += 1;
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    const auth = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });
    const sandbox = auth.ok ? await auth.resolveSandbox() : auth;
    if (sandbox.ok) sandbox.releaseSlot();

    assert({
      given: 'a successfully resolved sandbox whose caller releases the slot it reserved',
      should: 'expose releaseSlot on the sandbox result and release exactly the one slot taken',
      actual: { hasRelease: sandbox.ok ? typeof sandbox.releaseSlot : null, releases },
      expected: { hasRelease: 'function', releases: 1 },
    });
  });

  it('audits the resolved launch command (override preferred) against the resolved drive on success', async () => {
    const audits: Array<{ command: string; driveId: string | null }> = [];
    const { deps } = buildDeps({
      resolveShell: async () => ({
        ok: true,
        shell: { ...shellRow, command: 'claude --print' },
        cwd: '/home/user',
        spriteExecId: null,
      }),
      writeAudit: ({ command, driveId }) => {
        audits.push({ command, driveId });
      },
    });
    const checkAuth = buildShellCheckAuth(deps);

    const auth = await checkAuth({ actor: credentialActor('u-1', null), shellId: 'shl-1' });
    if (auth.ok) await auth.resolveSandbox();

    assert({
      given: 'a resolved shell with a command override',
      should: 'record the override in the audit line under the session drive',
      actual: audits,
      expected: [{ command: 'claude --print', driveId: 'drive-1' }],
    });
  });
});

describe('localShellRefusal', () => {
  it('names each local-env refusal by what the person can do about it, never "cannot reach" for a computer that is reachable', () => {
    assert({
      given: 'every refusal the local-env gate can return',
      should: 'map owner-only, revoked, code-exec and not-allowed to their own reasons, and anything else to local_refused',
      actual: ['bind_policy', 'revoked', 'code_exec_denied', 'flag_disabled', 'no_server_ops', 'not_connected', 'substrate_unsupported'].map(localShellRefusal),
      expected: ['local_owner_only', 'local_revoked', 'code_execution_denied', 'local_not_allowed', 'local_not_allowed', 'local_refused', 'local_refused'],
    });
  });
});

describe('shellSandboxFailureReason', () => {
  it('names a funding refusal, and otherwise the denial, then the reason', () => {
    const cases = [
      { failure: { reason: 'denied', denial: 'not_authorized', detail: 'no_credits' }, expected: 'no_credits' },
      { failure: { reason: 'denied', denial: 'not_authorized', detail: 'org_wallet_paused' }, expected: 'org_wallet_paused' },
      { failure: { reason: 'denied', denial: 'not_authorized', detail: 'tier_ineligible' }, expected: 'not_authorized' },
      { failure: { reason: 'provision_failed', detail: 'boom' }, expected: 'provision_failed' },
    ];
    for (const { failure, expected } of cases) {
      assert({ given: JSON.stringify(failure), should: `answer ${expected}`, actual: shellSandboxFailureReason(failure), expected });
    }
  });
});
