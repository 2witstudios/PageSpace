import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { isFeatureEnabled, listReachableOrgIds, getOrgPolicies } = vi.hoisted(() => ({ isFeatureEnabled: vi.fn(), listReachableOrgIds: vi.fn(), getOrgPolicies: vi.fn() }));
vi.mock('@pagespace/lib/feature-flags/feature-flag-repository', () => ({ isFeatureEnabled }));
vi.mock('@pagespace/lib/permissions/reachable-orgs', () => ({ listReachableOrgIds }));
vi.mock('@pagespace/lib/organizations/policy-reader', () => ({ getOrgPolicies }));

import { isRouterOn, routerBlockedReason } from '../access';

// Which orgs count is proved against Postgres in access.integration.test.ts.
beforeEach(() => {
  vi.stubEnv('OPENROUTER_DEFAULT_API_KEY', 'key');
  isFeatureEnabled.mockReset().mockResolvedValue(true);
  listReachableOrgIds.mockReset().mockResolvedValue(['org1', 'org2']);
  getOrgPolicies.mockReset().mockResolvedValue({ providerAllowlist: null, modelAllowlist: null });
});
afterEach(() => vi.unstubAllEnvs());

const blocked = (over = {}) => routerBlockedReason({ userId: 'u1', ownModelKey: false, contentDriveIds: ['d1'], ...over });

describe('isRouterOn', () => {
  it.each([true, false])('is the person\'s own flag: %s', async (value) => {
    isFeatureEnabled.mockResolvedValue(value);
    expect(await isRouterOn('u1')).toBe(value);
    expect(isFeatureEnabled).toHaveBeenCalledWith('skill_router', 'u1');
  });

  it('is off when the flag cannot be read', async () => {
    isFeatureEnabled.mockRejectedValue(new Error('db'));
    expect(await isRouterOn('u1')).toBe(false);
  });
});

describe('routerBlockedReason', () => {
  it('blocks a turn on the person\'s own model key', async () => {
    expect(await blocked({ ownModelKey: true })).toBe('own-model-key');
  });

  it('blocks a deployment without a key for the model', async () => {
    vi.stubEnv('OPENROUTER_DEFAULT_API_KEY', '');
    expect(await blocked()).toBe('not-configured');
  });

  it('allows a turn when no org they can reach restricts models', async () => {
    expect(await blocked({ agentPageId: 'a1', contentDriveIds: ['d1', null, undefined] })).toBeNull();
    expect(listReachableOrgIds).toHaveBeenCalledWith({ userId: 'u1', agentPageId: 'a1', driveIds: ['d1'] });
  });

  it('blocks when any one of those orgs does', async () => {
    getOrgPolicies.mockImplementation(async (id: string) => ({ providerAllowlist: null, modelAllowlist: id === 'org2' ? [] : null }));
    expect(await blocked()).toBe('org-model-policy');
  });

  it('never answers "allowed" when the orgs cannot be read', async () => {
    listReachableOrgIds.mockRejectedValue(new Error('db'));
    await expect(blocked()).rejects.toThrow('db');
  });
});
