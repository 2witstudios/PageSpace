import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { isFeatureEnabled, select } = vi.hoisted(() => ({ isFeatureEnabled: vi.fn(), select: vi.fn() }));
vi.mock('@pagespace/lib/feature-flags/feature-flag-repository', () => ({ isFeatureEnabled }));
vi.mock('@pagespace/db/db', () => ({ db: { select } }));

import { isRouterOn, routerBlockedReason } from '../access';

// Which orgs count is proved against Postgres in access.integration.test.ts.
beforeEach(() => {
  vi.stubEnv('OPENROUTER_DEFAULT_API_KEY', 'key');
  isFeatureEnabled.mockReset().mockResolvedValue(true);
  select.mockReset().mockImplementation(() => {
    throw new Error('db');
  });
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

  it('never answers "allowed" when the orgs cannot be read', async () => {
    await expect(blocked()).rejects.toThrow('db');
  });
});
