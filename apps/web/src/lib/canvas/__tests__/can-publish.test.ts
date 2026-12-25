import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getOrgPolicies } = vi.hoisted(() => ({ getOrgPolicies: vi.fn() }));
vi.mock('@pagespace/lib/organizations/policy-reader', () => ({ getOrgPolicies }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { api: { warn: vi.fn() } } }));
vi.mock('../published-storage', () => ({ isPublishConfigured: () => Boolean(process.env.PUBLISH_BUCKET) }));

import { withCanPublish } from '../can-publish';

const drives = [
  { id: 'home', kind: 'HOME', orgId: null },
  { id: 'mine', kind: 'STANDARD', orgId: null },
  { id: 'on', kind: 'STANDARD', orgId: 'org-on' },
  { id: 'off-1', kind: 'STANDARD', orgId: 'org-off' },
  { id: 'off-2', kind: 'STANDARD', orgId: 'org-off' },
] as const;
const publishable = async () => (await withCanPublish(drives)).filter(({ canPublish }) => canPublish).map(({ id }) => id);

beforeEach(() => {
  vi.stubEnv('PUBLISH_BUCKET', 'bucket');
  vi.stubEnv('CANVAS_PUBLISHING_DISABLED', '');
  getOrgPolicies.mockReset().mockImplementation(async (orgId: string) => ({ publishWeb: orgId === 'org-on' }));
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('withCanPublish', () => {
  it('leaves out the Home drive and the drives of an org that does not allow publishing', async () => {
    expect(await publishable()).toEqual(['mine', 'on']);
    expect(getOrgPolicies).toHaveBeenCalledTimes(2);
  });

  it.each([['PUBLISH_BUCKET', ''], ['CANVAS_PUBLISHING_DISABLED', 'true']])('leaves out every drive with %s=%j, without asking for policies', async (name, value) => {
    vi.stubEnv(name, value);
    expect(await publishable()).toEqual([]);
    expect(getOrgPolicies).not.toHaveBeenCalled();
  });

  it('still answers when a policy cannot be read', async () => {
    getOrgPolicies.mockRejectedValue(new Error('db'));
    expect(await publishable()).toEqual(['mine', 'on', 'off-1', 'off-2']);
  });
});
