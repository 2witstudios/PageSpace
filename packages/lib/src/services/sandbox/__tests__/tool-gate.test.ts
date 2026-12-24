import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { gateSandboxToolCall, type SandboxToolGateDeps } from '../tool-gate';
import { credentialActor } from '../../../permissions/access-actor';

// A fully-permissive set of injected deps; each test overrides the one boundary
// it exercises so a single denial is never masked by another check.
function allowDeps(overrides: Partial<SandboxToolGateDeps> = {}): SandboxToolGateDeps {
  return {
    isEnabled: () => true,
    authorize: async () => ({ ok: true }),
    checkQuota: async () => ({ allowed: true }),
    ...overrides,
  };
}

const input = {
  actor: credentialActor('u1', null),
  driveId: 'd1',
  tenantId: 't1',
  tier: 'pro' as const,
};

describe('gateSandboxToolCall', () => {
  it('given the kill-switch off, should deny before any authz or quota IO', async () => {
    let authorized = false;
    let quotaChecked = false;
    const result = await gateSandboxToolCall({
      ...input,
      deps: allowDeps({
        isEnabled: () => false,
        authorize: async () => {
          authorized = true;
          return { ok: true };
        },
        checkQuota: async () => {
          quotaChecked = true;
          return { allowed: true };
        },
      }),
    });
    expect(result).toEqual({ ok: false, reason: 'kill_switch_off', error: expect.any(String) });
    expect(authorized).toBe(false);
    expect(quotaChecked).toBe(false);
  });

  it('given an actor without drive access, should deny and not check quota', async () => {
    let quotaChecked = false;
    const result = await gateSandboxToolCall({
      ...input,
      deps: allowDeps({
        authorize: async () => ({ ok: false, reason: 'no_drive_access' }),
        checkQuota: async () => {
          quotaChecked = true;
          return { allowed: true };
        },
      }),
    });
    expect(result).toMatchObject({ ok: false, reason: 'no_drive_access' });
    expect(quotaChecked).toBe(false);
  });

  it('given an authorized actor at the concurrency ceiling, should deny with concurrency_limit', async () => {
    const result = await gateSandboxToolCall({
      ...input,
      deps: allowDeps({
        checkQuota: async () => ({ allowed: false, reason: 'concurrency_limit' }),
      }),
    });
    expect(result).toMatchObject({ ok: false, reason: 'concurrency_limit' });
  });

  it('given kill-switch on, authorized, and within quota, should allow', async () => {
    const result = await gateSandboxToolCall({ ...input, deps: allowDeps() });
    expect(result).toEqual({ ok: true });
  });

  it('given an authorize dependency that throws, should fail closed to a denial', async () => {
    const result = await gateSandboxToolCall({
      ...input,
      deps: allowDeps({
        authorize: async () => {
          throw new Error('db down');
        },
      }),
    });
    expect(result).toMatchObject({ ok: false, reason: 'error' });
  });

  it('given no driveId and kill switch on, authorized, not rate limited, should allow', async () => {
    const result = await gateSandboxToolCall({
      actor: credentialActor('u1', null),
      tier: 'pro',
      deps: allowDeps(),
    });
    expect(result).toEqual({ ok: true });
  });

  it('given no driveId and kill switch off, should deny with kill_switch_off', async () => {
    const result = await gateSandboxToolCall({
      actor: credentialActor('u1', null),
      tier: 'pro',
      deps: allowDeps({ isEnabled: () => false }),
    });
    expect(result).toEqual({ ok: false, reason: 'kill_switch_off', error: expect.any(String) });
  });

  it('given an agent-origin run, should pass requestOrigin and agentPageId through to authorize', async () => {
    let seen: { requestOrigin?: string; agentPageId?: string } = {};
    await gateSandboxToolCall({
      ...input,
      requestOrigin: 'agent',
      agentPageId: 'agent-page-1',
      deps: allowDeps({
        authorize: async ({ requestOrigin, agentPageId }) => {
          seen = { requestOrigin, agentPageId };
          return { ok: true };
        },
      }),
    });
    expect(seen).toEqual({ requestOrigin: 'agent', agentPageId: 'agent-page-1' });
  });
});

describe('gateSandboxToolCall in the Home env', () => {
  beforeEach(() => vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', 'true'));
  afterEach(() => vi.unstubAllEnvs());
  it('names the env to the authorizer and tells the quota it is Home', async () => {
    let seen: unknown;
    const result = await gateSandboxToolCall({
      ...input, tier: 'free', homeEnvId: 'env-home',
      deps: allowDeps({
        authorize: async ({ envId }) => { seen = envId; return { ok: true }; },
        checkQuota: async ({ homeEnv }) => (homeEnv ? { allowed: true } : { allowed: false, reason: 'tier_ineligible' }),
      }),
    });
    expect(result).toEqual({ ok: true });
    expect(seen).toBe('env-home');
  });

  it('a free payer outside Home is refused, and told where code does run', async () => {
    const result = await gateSandboxToolCall({ ...input, tier: 'free', deps: { isEnabled: () => true, authorize: async () => ({ ok: true }) , checkQuota: async ({ homeEnv }) => (homeEnv ? { allowed: true } : { allowed: false, reason: 'tier_ineligible' }) } });
    expect(result).toMatchObject({ ok: false, reason: 'tier_ineligible', error: expect.stringContaining('Home environment') });
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', undefined);
    expect(await gateSandboxToolCall({ ...input, tier: 'free', deps: allowDeps({ checkQuota: async () => ({ allowed: false, reason: 'tier_ineligible' }) }) }))
      .toEqual({ ok: false, reason: 'tier_ineligible', error: 'Running code requires a Pro plan or above.' });
  });
});

describe('gateSandboxToolCall for a call that runs on no machine', () => {
  it('asks the authorizer, and takes no notice of how many runs are in flight', async () => {
    const authorize = vi.fn(async () => ({ ok: true as const }));
    const checkQuota = vi.fn(async () => ({ allowed: false as const, reason: 'concurrency_limit' as const }));
    expect(await gateSandboxToolCall({ ...input, machineless: true, deps: allowDeps({ authorize, checkQuota }) })).toEqual({ ok: true });
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ machineless: true, driveId: 'd1' }));
    expect(checkQuota).not.toHaveBeenCalled();
  });

  it('is refused when the authorizer refuses', async () => {
    const authorize = async () => ({ ok: false as const, reason: 'insufficient_role' as const });
    expect(await gateSandboxToolCall({ ...input, machineless: true, deps: allowDeps({ authorize }) })).toMatchObject({ ok: false, reason: 'insufficient_role' });
  });
});
