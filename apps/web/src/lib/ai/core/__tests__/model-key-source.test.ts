import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockIsFeatureEnabled, mockListForUser, mockSelect, mockInsert, mockIsOnPrem, mockPlaneConfigured } = vi.hoisted(() => ({
  mockInsert: vi.fn(),
  mockIsFeatureEnabled: vi.fn(),
  mockListForUser: vi.fn(),
  mockSelect: vi.fn(),
  mockIsOnPrem: vi.fn(() => false),
  mockPlaneConfigured: vi.fn(() => true),
}));

vi.mock('@pagespace/db/db', () => ({ db: { select: mockSelect, insert: mockInsert } }));
const mockNe = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/db/operators', () => ({ and: vi.fn(), eq: vi.fn(), inArray: vi.fn(), ne: mockNe }));
vi.mock('@pagespace/db/schema/core', () => ({ drives: { id: 'id', orgId: 'orgId', ownerId: 'ownerId' } }));
vi.mock('@pagespace/db/schema/monitoring', () => ({ aiUsageLogs: { id: 'id', conversationId: 'conversationId', keySource: 'keySource' } }));
vi.mock('@pagespace/db/schema/model-key-history', () => ({ modelKeyManagedConversations: { conversationId: 'conversationId', userId: 'userId' } }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { ai: { warn: vi.fn() } } }));
vi.mock('@pagespace/lib/deployment-mode', () => ({ isOnPrem: mockIsOnPrem }));
vi.mock('@pagespace/lib/permissions/drive-relationship', () => ({ isDriveLead: (userId: string, drive: { ownerId: string | null }) => drive.ownerId === userId }));
vi.mock('@pagespace/lib/feature-flags/feature-flag-repository', () => ({ isFeatureEnabled: mockIsFeatureEnabled }));
vi.mock('@pagespace/lib/agent-accounts/agent-account-repository', () => ({ createAgentAccountRepository: () => ({ listForUser: mockListForUser }) }));
vi.mock('@pagespace/lib/agent-accounts/inference/model-key', () => ({ isModelKeyAccount: (row: { slug: string }) => row.slug === 'openrouter-model-key' }));
vi.mock('@/lib/agent-accounts/agent-accounts-config', () => ({ isAgentAccountsConfigured: mockPlaneConfigured }));

import { decideModelKeySource, isBilledKeySource, markManagedConversation, resolveModelKeySource } from '../model-key-source';

const base = {
  onPrem: false,
  backend: 'openrouter',
  flagEnabled: true,
  hasModelKey: true,
  orgGoverned: false,
  fundedByAnother: false,
  conversationOnManagedKey: false,
  planeConfigured: true,
};

describe('decideModelKeySource', () => {
  it('given an enabled person with a key, on OpenRouter, outside any org, funding it themselves, should use their key', () => {
    expect(decideModelKeySource(base)).toEqual({ source: 'user_key' });
  });

  it('given the flag off, no key, a non-OpenRouter provider or on-prem, should use PageSpace\'s key exactly as before', () => {
    const actual = [{ flagEnabled: false }, { hasModelKey: false }, { backend: 'glm' }, { backend: 'ollama' }, { onPrem: true }].map((change) => decideModelKeySource({ ...base, ...change }).source);
    expect(actual).toEqual(['managed', 'managed', 'managed', 'managed', 'managed']);
  });

  it('given a call an org governs (its drive or its content), should use PageSpace\'s key, never the person\'s', () => {
    expect(decideModelKeySource({ ...base, orgGoverned: true })).toEqual({ source: 'managed', byokActive: true });
  });

  it('given a call in a drive someone else owns, whose wallet may pay, should use PageSpace\'s key (a key is only ever the funder\'s)', () => {
    expect(decideModelKeySource({ ...base, fundedByAnother: true })).toEqual({ source: 'managed', byokActive: true });
  });

  it('given a conversation that already ran on PageSpace\'s key, should stay there: its history may hold an org\'s content', () => {
    expect(decideModelKeySource({ ...base, conversationOnManagedKey: true })).toEqual({ source: 'managed', byokActive: true });
  });

  it('given a call that would use the person\'s key but no credential plane, should refuse rather than run on PageSpace\'s key', () => {
    expect(decideModelKeySource({ ...base, planeConfigured: false })).toEqual({ source: 'refused', reason: 'byok_unavailable' });
  });

  it('given a flag whose state could not be read, for a person with a key, should refuse rather than bill PageSpace credits', () => {
    expect(decideModelKeySource({ ...base, flagEnabled: null })).toEqual({ source: 'refused', reason: 'byok_unavailable' });
  });

  it('given a flag whose state could not be read but a call PageSpace\'s key would run anyway, should use PageSpace\'s key', () => {
    const actual = [{ hasModelKey: false }, { orgGoverned: true }, { fundedByAnother: true }].map((change) => decideModelKeySource({ ...base, flagEnabled: null, ...change }).source);
    expect(actual).toEqual(['managed', 'managed', 'managed']);
  });
});

describe('isBilledKeySource', () => {
  it('given the person\'s own key, should not bill; anything else, should', () => {
    expect([isBilledKeySource('user_key'), isBilledKeySource('managed'), isBilledKeySource(undefined)]).toEqual([false, true, true]);
  });
});

/** db.select().from().where() resolves to the drive rows; .limit() on it resolves to the usage rows. */
function readsReturn({ drives = [], usage = [], marks = [] }: { drives?: Array<{ id: string; orgId: string | null; ownerId: string }>; usage?: Array<{ id: string }>; marks?: Array<{ conversationId: string }> }) {
  mockSelect.mockImplementation((columns: Record<string, unknown>) => ({
    from: () => ({
      where: () => {
        const rows = 'ownerId' in columns ? drives : 'conversationId' in columns ? marks : usage;
        return Object.assign(Promise.resolve(rows), { limit: async () => rows });
      },
    }),
  }));
}

describe('resolveModelKeySource', () => {
  const activeKey = { slug: 'openrouter-model-key', ownerKind: 'user', status: 'active', credentialVersion: 1 };

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsFeatureEnabled.mockResolvedValue(true);
    mockListForUser.mockResolvedValue([activeKey]);
    readsReturn({});
  });

  it('given a call in the person\'s own personal drive, should use their key', async () => {
    readsReturn({ drives: [{ id: 'd1', orgId: null, ownerId: 'u1' }] });
    expect(await resolveModelKeySource({ userId: 'u1', provider: 'openrouter', driveId: 'd1' })).toEqual({ source: 'user_key' });
  });

  it('given a call in a personal drive another person owns, should use PageSpace\'s key', async () => {
    readsReturn({ drives: [{ id: 'd1', orgId: null, ownerId: 'u2' }] });
    expect(await resolveModelKeySource({ userId: 'u1', provider: 'openrouter', driveId: 'd1' })).toEqual({ source: 'managed', byokActive: true });
  });

  it('given a content drive an org owns, should use PageSpace\'s key whoever owns the call\'s drive', async () => {
    readsReturn({ drives: [{ id: 'd1', orgId: null, ownerId: 'u1' }, { id: 'org-drive', orgId: 'org1', ownerId: 'u3' }] });
    expect(await resolveModelKeySource({ userId: 'u1', provider: 'openrouter', driveId: 'd1', contentDriveIds: ['org-drive'] })).toEqual({ source: 'managed', byokActive: true });
  });

  it('given org-derived content (memory distilled from an org), should use PageSpace\'s key', async () => {
    expect(await resolveModelKeySource({ userId: 'u1', provider: 'openrouter', driveId: null, contentOrgIds: ['org1'] })).toEqual({ source: 'managed', byokActive: true });
  });

  it('given a conversation with a call on PageSpace\'s key, should keep it there; with none, should use the person\'s key', async () => {
    readsReturn({ usage: [{ id: 'log1' }] });
    const withManaged = await resolveModelKeySource({ userId: 'u1', provider: 'openrouter', driveId: null, conversationId: 'c1' });
    readsReturn({ usage: [] });
    const withoutManaged = await resolveModelKeySource({ userId: 'u1', provider: 'openrouter', driveId: null, conversationId: 'c1' });
    // The ratchet reads only calls NOT on the person's key: one of their own calls never pins the conversation.
    expect([withManaged.source, withoutManaged.source, mockNe.mock.calls[0]]).toEqual(['managed', 'user_key', ['keySource', 'user_key']]);
  });

  it('given a conversation marked as run on PageSpace\'s key (before its usage row exists), should keep it there', async () => {
    readsReturn({ marks: [{ conversationId: 'c1' }], usage: [] });
    expect((await resolveModelKeySource({ userId: 'u1', provider: 'openrouter', driveId: null, conversationId: 'c1' })).source).toBe('managed');
  });

  it('given a flag lookup that fails, for a person with a key, should refuse; for one without, should use PageSpace\'s key', async () => {
    mockIsFeatureEnabled.mockRejectedValue(new Error('db down'));
    const withKey = await resolveModelKeySource({ userId: 'u1', provider: 'openrouter', driveId: null });
    mockListForUser.mockResolvedValue([]);
    const withoutKey = await resolveModelKeySource({ userId: 'u1', provider: 'openrouter', driveId: null });
    expect([withKey.source, withoutKey.source]).toEqual(['refused', 'managed']);
  });

  it('given neither the flag nor the keys readable, should leave the call to PageSpace\'s path, which reads the same database', async () => {
    mockIsFeatureEnabled.mockRejectedValue(new Error('db down'));
    mockListForUser.mockRejectedValue(new Error('db down'));
    expect(await resolveModelKeySource({ userId: 'u1', provider: 'openrouter', driveId: null })).toEqual({ source: 'managed' });
  });

  it('given the flag off, should read no key and no drive', async () => {
    mockIsFeatureEnabled.mockResolvedValue(false);
    const decision = await resolveModelKeySource({ userId: 'u1', provider: 'openrouter', driveId: 'd1' });
    expect([decision.source, mockListForUser.mock.calls.length, mockSelect.mock.calls.length]).toEqual(['managed', 0, 0]);
  });
});

describe('markManagedConversation', () => {
  const values = vi.fn(() => ({ onConflictDoNothing: async () => undefined }));
  beforeEach(() => {
    vi.clearAllMocks();
    mockInsert.mockReturnValue({ values });
    mockIsFeatureEnabled.mockResolvedValue(true);
    mockListForUser.mockResolvedValue([{ slug: 'openrouter-model-key', ownerKind: 'user', status: 'active', credentialVersion: 1 }]);
  });

  it('given a person with their own key switched on, should mark the conversation before the managed call runs', async () => {
    await markManagedConversation({ userId: 'u1', conversationId: 'c1' });
    expect(values.mock.calls).toEqual([[{ conversationId: 'c1', userId: 'u1' }]]);
  });

  it('given a decision that read no own key, or no conversation, should write nothing and read nothing', async () => {
    await markManagedConversation({ userId: 'u1', conversationId: 'c1', byokActive: false });
    await markManagedConversation({ userId: 'u1', conversationId: null });
    expect([values.mock.calls.length, mockIsFeatureEnabled.mock.calls.length]).toEqual([0, 0]);
  });

  it('given the flag off for the person, should write nothing', async () => {
    mockIsFeatureEnabled.mockResolvedValue(false);
    await markManagedConversation({ userId: 'u1', conversationId: 'c1' });
    expect(values.mock.calls.length).toBe(0);
  });
});
