/**
 * BYOK (ADR 0009 I6) at the tool boundary: a run on the person's own OpenRouter key reads no org's drive, whatever
 * model it runs and whatever the org's model allowlist says; a run on PageSpace's key is judged by POL-8 as before.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockGetDrivePolicies, mockPageDrive } = vi.hoisted(() => ({
  mockGetDrivePolicies: vi.fn(),
  mockPageDrive: vi.fn(),
}));

vi.mock('@pagespace/lib/organizations/policy-reader', () => ({ getDrivePolicies: mockGetDrivePolicies }));
vi.mock('@pagespace/lib/organizations/org-action-decisions', () => ({
  // An allowlist that allows every model: only the key source can refuse here.
  toolModelDecision: vi.fn(() => ({ ok: true })),
}));
vi.mock('@pagespace/db/db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: mockPageDrive }) }) }) },
}));
vi.mock('@pagespace/db/operators', () => ({ eq: vi.fn() }));
vi.mock('@pagespace/db/schema/core', () => ({ pages: { id: 'id', driveId: 'driveId' } }));
vi.mock('@pagespace/lib/permissions/permissions', () => ({}));
vi.mock('@pagespace/lib/permissions/agent-permissions', () => ({}));
vi.mock('@pagespace/lib/permissions/app-permissions', () => ({}));
vi.mock('@pagespace/lib/services/drive-member-service', () => ({}));
vi.mock('@pagespace/lib/permissions/actor-authentication', () => ({}));
vi.mock('@pagespace/lib/agents/imago-reach', () => ({}));

import { pageReadableByModel } from '../actor-permissions';

const run = (modelKeySource: 'managed' | 'user_key') => ({ aiProvider: 'openrouter', aiModel: 'openai/gpt-5.5', runsModel: true as const, modelKeySource });

describe('pageReadableByModel on the person\'s own key', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPageDrive.mockResolvedValue([{ driveId: 'drive-1' }]);
  });

  it('given a page in an org\'s drive whose allowlist permits the model, should refuse it on the person\'s key and admit it on PageSpace\'s', async () => {
    mockGetDrivePolicies.mockResolvedValue({ orgId: 'org-1', policies: {} });
    expect([await pageReadableByModel(run('user_key'), 'page-1'), await pageReadableByModel(run('managed'), 'page-1')]).toEqual([false, true]);
  });

  it('given a page in a personal drive, should admit it on the person\'s key', async () => {
    mockGetDrivePolicies.mockResolvedValue(null);
    expect(await pageReadableByModel(run('user_key'), 'page-1')).toBe(true);
  });
});
