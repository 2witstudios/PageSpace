import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  isFeatureEnabled: vi.fn(),
  getMemberDriveIds: vi.fn(),
  listOrgIdsOfDrives: vi.fn(),
  getOrgPolicies: vi.fn(),
}));
vi.mock('@pagespace/lib/feature-flags/feature-flag-repository', () => ({ isFeatureEnabled: mocks.isFeatureEnabled }));
vi.mock('@pagespace/lib/permissions/member-drives', () => ({ getMemberDriveIds: mocks.getMemberDriveIds }));
vi.mock('@pagespace/lib/organizations/policy-reader', () => ({ listOrgIdsOfDrives: mocks.listOrgIdsOfDrives, getOrgPolicies: mocks.getOrgPolicies }));

import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { decideRouterAccess } from '../access';

const decide = (over = {}) =>
  decideRouterAccess({ actor: { userId: 'u1' } as AccessActor, ownModelKey: false, contentDriveIds: ['d2', null, undefined], ...over });

beforeEach(() => {
  vi.stubEnv('OPENROUTER_DEFAULT_API_KEY', 'key');
  mocks.isFeatureEnabled.mockReset().mockResolvedValue(true);
  mocks.getMemberDriveIds.mockReset().mockResolvedValue(['d1']);
  mocks.listOrgIdsOfDrives.mockReset().mockResolvedValue(['org1']);
  mocks.getOrgPolicies.mockReset().mockResolvedValue({ providerAllowlist: null, modelAllowlist: null });
});
afterEach(() => vi.unstubAllEnvs());

describe('decideRouterAccess', () => {
  it('is off, and reads nothing else, for a person without the flag', async () => {
    mocks.isFeatureEnabled.mockResolvedValue(false);
    expect(await decide()).toEqual({ on: false, flagged: false, reason: 'flag-off' });
    expect(mocks.isFeatureEnabled).toHaveBeenCalledWith('skill_router', 'u1');
    expect(mocks.getMemberDriveIds).not.toHaveBeenCalled();
  });

  it('is on for a flagged person whose orgs restrict nothing', async () => {
    expect(await decide()).toEqual({ on: true });
    expect(mocks.listOrgIdsOfDrives).toHaveBeenCalledWith(['d1', 'd2']);
  });

  it.each([
    { providerAllowlist: ['openrouter'], modelAllowlist: null },
    { providerAllowlist: null, modelAllowlist: ['typesafe/jev-1.14'] },
    { providerAllowlist: [], modelAllowlist: null },
  ])('is off when one of their orgs restricts models or providers at all: %j', async (restricting) => {
    mocks.listOrgIdsOfDrives.mockResolvedValue(['org1', 'org2']);
    mocks.getOrgPolicies.mockImplementation(async (id: string) => (id === 'org2' ? restricting : { providerAllowlist: null, modelAllowlist: null }));
    expect(await decide()).toEqual({ on: false, flagged: true, reason: 'org-model-policy' });
  });

  it('is off on their own model key, and without a deployment key', async () => {
    expect(await decide({ ownModelKey: true })).toMatchObject({ on: false, reason: 'own-model-key' });
    vi.stubEnv('OPENROUTER_DEFAULT_API_KEY', '');
    expect(await decide()).toMatchObject({ on: false, reason: 'not-configured' });
  });

  it('is off, never a throw, when any read fails', async () => {
    mocks.isFeatureEnabled.mockRejectedValue(new Error('db'));
    expect(await decide()).toEqual({ on: false, flagged: false, reason: 'access-check-failed' });
    mocks.isFeatureEnabled.mockResolvedValue(true);
    mocks.getMemberDriveIds.mockRejectedValue(new Error('db'));
    expect(await decide()).toEqual({ on: false, flagged: true, reason: 'access-check-failed' });
  });
});
