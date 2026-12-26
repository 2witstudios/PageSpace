import { describe, it, vi, beforeEach, expect } from 'vitest';
import { assert } from '@/test/riteway';
import { HELD_DRIVES, automationActor, type AccessActor } from '@pagespace/lib/permissions/access-actor';

/**
 * Discovery Service Tests
 *
 * Discovery is "blind" — it never sees the current profile. Its output is a
 * flat list of claims, each tagged with the field it belongs to, so the caller
 * can stage them for corroboration.
 */

const mockGetMemberDriveIds = vi.fn(async (_actor: AccessActor, _options: { includeTrashed: boolean }) => ['drive-1']);
// The one member-drive set (org-aware).
vi.mock('@pagespace/lib/permissions/member-drives', () => ({
  getMemberDriveIds: (actor: AccessActor, options: { includeTrashed: boolean }) => mockGetMemberDriveIds(actor, options),
}));

// POL-8: the drives whose org lets the discovery model read them. Default: every drive.
const mockScopeReadableByModel = vi.fn(async (_use: { provider: string; modelId: string }, scope: { driveIds: readonly string[] }) => ({ driveIds: [...scope.driveIds], pageIds: [] as string[] }));
// memberDrivesReadableByModel is the shared rule (the person's member drives, judged by scopeReadableByModel, and
// whether ALL passed), composed here from the two mocked reads so each stays observable.
vi.mock('@/lib/ai/core/org-model-policy', () => ({
  memberDrivesReadableByModel: async (actor: AccessActor, use: { provider: string; modelId: string }) => {
    const memberDriveIds: string[] = await mockGetMemberDriveIds(actor, { includeTrashed: true });
    const { driveIds } = await mockScopeReadableByModel(use, { driveIds: memberDriveIds });
    return { driveIds, allReadable: driveIds.length === memberDriveIds.length };
  },
}));
// Built-in Imago pages are looked up in the database; discovery-service.integration.test.ts covers them.
vi.mock('@/lib/ai/core/person-written', () => ({ writtenByPerson: vi.fn() }));
vi.mock('@/lib/ai/core/imago-chat-access', () => ({ onImagoPage: vi.fn(), notOnImagoPage: vi.fn() }));
// So are moved chats.
vi.mock('@pagespace/lib/agents/conversation-moves', () => ({ notBeforeMove: vi.fn() }));
const mockOrgIdsOfDrives = vi.fn(async (_driveIds: readonly string[]) => [] as string[]);
vi.mock('@pagespace/lib/permissions/org-derived-content', () => ({
  orgIdsOfDrives: (driveIds: readonly string[]) => mockOrgIdsOfDrives(driveIds),
}));

const mockDbSelect = vi.fn();
vi.mock('@pagespace/db/db', () => ({
  db: { select: (...args: unknown[]) => mockDbSelect(...args) },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
  and: vi.fn(),
  gte: vi.fn(),
  desc: vi.fn(),
  inArray: vi.fn(),
  isNotNull: vi.fn(),
  ne: vi.fn(),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', driveId: 'driveId' },
}));
vi.mock('@pagespace/db/schema/monitoring', () => ({
  activityLogs: {
    operation: 'operation',
    resourceType: 'resourceType',
    resourceTitle: 'resourceTitle',
    userId: 'userId',
    driveId: 'driveId',
    timestamp: 'timestamp',
  },
}));
vi.mock('@pagespace/db/schema/members', () => ({
  driveMembers: { userId: 'userId', driveId: 'driveId', acceptedAt: 'acceptedAt', role: 'role' },
}));
vi.mock('@pagespace/db/schema/conversations', () => ({
  conversations: { id: 'id', type: 'type', userId: 'userId', contextId: 'contextId' },
  messages: {
    conversationId: 'conversationId',
    content: 'content',
    role: 'role',
    isActive: 'isActive',
    status: 'status',
    userId: 'userId',
    createdAt: 'createdAt',
    id: 'id',
  },
}));
vi.mock('@/lib/ai/core/provider-factory', () => ({
  createAIProvider: vi.fn(async () => ({
    model: {},
    provider: 'zai',
    modelName: 'z-ai/glm-5.3-flash',
  })),
  isProviderError: vi.fn(() => false),
}));
vi.mock('@/lib/ai/core/ai-providers-config', () => ({
  BACKGROUND_HEAVY_PROVIDER: 'zai',
  BACKGROUND_HEAVY_MODEL: 'z-ai/glm-5.3-flash',
}));
const mockSupportsTemperature = vi.hoisted(() => vi.fn(async (_model: string, _provider: string) => true));
vi.mock('@/lib/ai/core/model-capabilities', () => ({ supportsTemperature: mockSupportsTemperature }));
vi.mock('@pagespace/lib/monitoring/ai-monitoring', () => ({
  AIMonitoring: { trackUsage: vi.fn() },
  // These are pure-telemetry call sites: they hand the tracking promise to a NAMED
  // discard rather than leaving it to float, so the mocked module has to provide it.
  discardUsageOutcome: (tracking: Promise<unknown>) => {
    void Promise.resolve(tracking).then(
      () => undefined,
      () => undefined,
    );
  },
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { api: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } },
}));

const mockGenerateObject = vi.fn();
vi.mock('ai', () => ({
  generateObject: (...args: unknown[]) => mockGenerateObject(...args),
}));

const { mockReserve, mockReleaseMemoryHold } = vi.hoisted(() => {
  const mockReleaseMemoryHold = vi.fn();
  return {
    mockReleaseMemoryHold,
    mockReserve: vi.fn(async (_userId: string, _call: { provider: string; model: string; inputChars: number }) => ({ allowed: true as const, holdId: 'hold-m', walletId: 'w-root', release: mockReleaseMemoryHold })),
  };
});
vi.mock('../memory-credit', () => ({ reserveMemoryCall: mockReserve }));

/**
 * Stand in for the two query shapes this module uses:
 *   message/activity reads  → .where().orderBy().limit()  (awaited at the end)
 *   drive-membership reads  → .where()                    (awaited directly)
 *
 * `where()` therefore has to be both thenable and chainable.
 */
function setupDb(messageRows: unknown[], driveRows: unknown[] = [{ driveId: 'drive-1' }]) {
  // The module runs two `.limit()` queries: page messages, then activity. Serving `messageRows` to every one would silently duplicate
  // the transcript, which would make an index-resolution assertion meaningless.
  // So the rows are served ONCE and later queries come back empty.
  let served = false;
  mockDbSelect.mockImplementation(() => {
    const chain = {
      from: () => chain,
      innerJoin: () => chain,
      orderBy: () => chain,
      limit: () => {
        if (served) return Promise.resolve([]);
        served = true;
        return Promise.resolve(messageRows);
      },
      // Awaiting the chain directly resolves the drive-membership shape.
      where: () => Object.assign(Promise.resolve(driveRows), chain),
    };
    return chain;
  });
}

function messages(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    content: `Message ${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    createdAt: new Date(Date.now() - i * 1000),
  }));
}

describe('runDiscoveryPasses', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSupportsTemperature.mockResolvedValue(true);
    mockReserve.mockImplementation(async () => ({ allowed: true as const, holdId: 'hold-m', walletId: 'w-root', release: mockReleaseMemoryHold }));
  });

  it('returns no claims when there is too little conversation to read', async () => {
    setupDb([]);
    const { runDiscoveryPasses } = await import('../discovery-service');

    const result = await runDiscoveryPasses('user-with-no-data');

    assert({
      given: 'a user with fewer than 3 messages',
      should: 'return no claims and not call the model at all',
      actual: { claims: result.claims, modelCalls: mockGenerateObject.mock.calls.length },
      expected: { claims: [], modelCalls: 0 },
    });
  });

  it('DRV-5 (partial) X-6 (partial) scopes page-agent messages and activity to the org-aware member-drive set, never a drive_members read of its own', async () => {
    setupDb(messages(10));
    mockGenerateObject.mockResolvedValue({
      object: { claims: [] },
      usage: { inputTokens: 10, outputTokens: 5 },
    });

    const { runDiscoveryPasses } = await import('../discovery-service');
    await runDiscoveryPasses('user-org-member');

    assert({
      given: 'a user whose member drives come from the permissions layer',
      should: 'ask getMemberDriveIds (trash included, as before) for both the message and the activity scope',
      actual: mockGetMemberDriveIds.mock.calls,
      expected: [[automationActor('user-org-member', 'memory-discovery', HELD_DRIVES), { includeTrashed: true }], [automationActor('user-org-member', 'memory-discovery', HELD_DRIVES), { includeTrashed: true }]],
    });
  });

  it('SEC-2 (partial) records as contributing orgs exactly the drives whose messages and activity the passes read', async () => {
    // The two reads run concurrently, so each is told apart by its shape: activity joins nothing, messages join
    // conversations and pages.
    const byJoins: unknown[][] = [
      [{ operation: 'update', resourceType: 'page', resourceTitle: 'Roadmap', driveId: 'drive-other-org' }],
      [],
      [{ content: 'To Imago', role: 'user', createdAt: new Date(Date.now() - 4000), driveId: 'drive-home', accountWide: true },
       { content: 'From an org page', role: 'user', createdAt: new Date(Date.now() - 5000), driveId: 'drive-org' },
       { content: 'From a personal page', role: 'user', createdAt: new Date(Date.now() - 6000), driveId: 'drive-personal' }],
    ];
    mockDbSelect.mockImplementation(() => {
      let joins = 0;
      const chain = {
        from: () => chain,
        innerJoin: () => { joins++; return chain; },
        orderBy: () => chain,
        limit: () => Promise.resolve(byJoins[joins] ?? []),
        where: () => Object.assign(Promise.resolve([]), chain),
      };
      return chain;
    });
    mockOrgIdsOfDrives.mockResolvedValueOnce(['org-a', 'org-b']);
    mockGenerateObject.mockResolvedValue({ object: { claims: [] }, usage: { inputTokens: 10, outputTokens: 5 } });

    const { runDiscoveryPasses } = await import('../discovery-service');
    const result = await runDiscoveryPasses('user-in-orgs');

    assert({
      given: 'a transcript with messages to Imago and to page agents, and workspace activity',
      should: 'resolve orgs from the page and activity drives only (a chat with Imago belongs to no drive) and return them',
      actual: { asked: [...(mockOrgIdsOfDrives.mock.calls[0]?.[0] ?? [])].sort(), orgIds: result.orgIds },
      expected: { asked: ['drive-org', 'drive-other-org', 'drive-personal'], orgIds: ['org-a', 'org-b'] },
    });
  });

  it('POL-8 (partial) reads only the member drives whose org allows the discovery model, for both scopes', async () => {
    mockGetMemberDriveIds.mockResolvedValueOnce(['personal', 'strict-org']).mockResolvedValueOnce(['personal', 'strict-org']);
    const strictOrgOut = async (_use: unknown, scope: { driveIds: readonly string[] }) => ({ driveIds: scope.driveIds.filter((d) => d !== 'strict-org'), pageIds: [] });
    mockScopeReadableByModel.mockImplementationOnce(strictOrgOut).mockImplementationOnce(strictOrgOut);
    setupDb(messages(10));
    mockGenerateObject.mockResolvedValue({ object: { claims: [] }, usage: { inputTokens: 10, outputTokens: 5 } });

    const { runDiscoveryPasses } = await import('../discovery-service');
    await runDiscoveryPasses('user-org-member');
    const { inArray } = await import('@pagespace/db/operators');

    expect(mockScopeReadableByModel).toHaveBeenCalledWith({ provider: 'zai', modelId: 'z-ai/glm-5.3-flash' }, { driveIds: ['personal', 'strict-org'] });
    expect(vi.mocked(inArray).mock.calls.map((c) => c[1])).toEqual([['personal'], ['personal']]);
  });

  it('POL-8 (partial) chats with Imago are read only when every org the person is in allows the discovery model (they belong to no drive, so any org\'s content may be in them)', async () => {
    const { runDiscoveryPasses } = await import('../discovery-service');
    const { notOnImagoPage } = await import('@/lib/ai/core/imago-chat-access');
    const leavesImagoOut = () => vi.mocked(notOnImagoPage).mock.calls.length > 0;
    mockGenerateObject.mockResolvedValue({ object: { claims: [] }, usage: { inputTokens: 10, outputTokens: 5 } });

    mockGetMemberDriveIds.mockResolvedValue(['personal', 'strict-org']);
    const strictOrgOut = async (_use: unknown, scope: { driveIds: readonly string[] }) => ({ driveIds: scope.driveIds.filter((d) => d !== 'strict-org'), pageIds: [] });
    mockScopeReadableByModel.mockImplementation(strictOrgOut);
    setupDb(messages(10));
    vi.mocked(notOnImagoPage).mockClear();
    await runDiscoveryPasses('user-org-member');
    expect(leavesImagoOut()).toBe(true);

    mockScopeReadableByModel.mockImplementation(async (_use, scope) => ({ driveIds: [...scope.driveIds], pageIds: [] }));
    setupDb(messages(10));
    vi.mocked(notOnImagoPage).mockClear();
    await runDiscoveryPasses('user-org-member');
    expect(leavesImagoOut()).toBe(false);

    mockGetMemberDriveIds.mockImplementation(async () => ['drive-1']);
  });

  it('tags each claim with the field of the pass that produced it', async () => {
    setupDb(messages(10));
    // Every pass returns an untagged claim; the caller must assign the field so
    // a model that omits or misreports `field` cannot file a claim in the wrong page.
    mockGenerateObject.mockResolvedValue({
      object: { claims: [{ claim: 'c', evidence: 'e', occurrencesInWindow: 2 }] },
      usage: { inputTokens: 10, outputTokens: 5 },
    });

    const { runDiscoveryPasses } = await import('../discovery-service');
    const result = await runDiscoveryPasses('user-with-data');

    assert({
      given: 'three passes each returning one claim',
      should: 'tag them bio, writingStyle, and rules respectively',
      actual: result.claims.map((c) => c.field).sort(),
      expected: ['bio', 'rules', 'writingStyle'],
    });
  });

  it('overrides a field the model reported incorrectly', async () => {
    setupDb(messages(10));
    // The bio pass returns a claim self-labelled as `rules`. The pass it came
    // from is the authority, not the model's own tag.
    mockGenerateObject.mockResolvedValue({
      object: {
        claims: [{ field: 'rules', claim: 'c', evidence: 'e', occurrencesInWindow: 2 }],
      },
      usage: { inputTokens: 10, outputTokens: 5 },
    });

    const { runDiscoveryPasses } = await import('../discovery-service');
    const result = await runDiscoveryPasses('user-with-data');

    assert({
      given: 'every pass mislabelling its claim as "rules"',
      should: 'still produce one claim per field, from the pass of origin',
      actual: result.claims.map((c) => c.field).sort(),
      expected: ['bio', 'rules', 'writingStyle'],
    });
  });

  it('carries evidence through so claims can be corroborated', async () => {
    setupDb(messages(10));
    mockGenerateObject.mockResolvedValue({
      object: {
        claims: [
          { claim: 'Be concise', evidence: 'keep it short', occurrencesInWindow: 3 },
        ],
      },
      usage: { inputTokens: 10, outputTokens: 5 },
    });

    const { runDiscoveryPasses } = await import('../discovery-service');
    const result = await runDiscoveryPasses('user-with-data');

    assert({
      given: 'a model response with evidence and an occurrence count',
      should: 'preserve both on the returned claim',
      actual: {
        evidence: result.claims[0].evidence,
        occurrencesInWindow: result.claims[0].occurrencesInWindow,
      },
      expected: { evidence: 'keep it short', occurrencesInWindow: 3 },
    });
  });

  it('resolves a cited message index against a chronological transcript', async () => {
    // The db returns newest-first (that is how the most recent N are picked),
    // so the transcript must be reversed before numbering. Numbering it
    // newest-first would make [0] the newest while a model reading a
    // conversation assumes ascending time — "cite the most recent message"
    // would then return a HIGH index and resolve to the OLDEST message.
    //
    // The failure is silent: the index is in range, so the out-of-range
    // fallback never fires, and today's evidence is stamped a week old —
    // inverting the corroboration rule, which keys entirely on evidenceAt.
    const newest = new Date('2026-03-12T00:00:00.000Z');
    const oldest = new Date('2026-03-05T00:00:00.000Z');
    setupDb([
      { content: 'newest', role: 'user', createdAt: newest },
      { content: 'middle', role: 'user', createdAt: new Date('2026-03-08T00:00:00.000Z') },
      { content: 'oldest', role: 'user', createdAt: oldest },
    ]);

    // Cite the highest index — what a model means by "the most recent message".
    mockGenerateObject.mockResolvedValue({
      object: {
        claims: [
          { claim: 'c', evidence: 'e', occurrencesInWindow: 1, evidenceMessageIndex: 2 },
        ],
      },
      usage: { inputTokens: 10, outputTokens: 5 },
    });

    const { runDiscoveryPasses } = await import('../discovery-service');
    const result = await runDiscoveryPasses('user-1');

    assert({
      given: 'a claim citing the highest message number',
      should: 'date it from the NEWEST message, not the oldest',
      actual: result.claims[0]?.evidenceAt,
      expected: newest,
    });
  });

  it('dates a claim from the oldest message when the cited index is unusable', async () => {
    const oldest = new Date('2026-03-05T00:00:00.000Z');
    setupDb([
      { content: 'newest', role: 'user', createdAt: new Date('2026-03-12T00:00:00.000Z') },
      { content: 'middle', role: 'user', createdAt: new Date('2026-03-08T00:00:00.000Z') },
      { content: 'oldest', role: 'user', createdAt: oldest },
    ]);

    mockGenerateObject.mockResolvedValue({
      object: {
        claims: [
          { claim: 'c', evidence: 'e', occurrencesInWindow: 1, evidenceMessageIndex: 999 },
        ],
      },
      usage: { inputTokens: 10, outputTokens: 5 },
    });

    const { runDiscoveryPasses } = await import('../discovery-service');
    const result = await runDiscoveryPasses('user-1');

    assert({
      given: 'an out-of-range message index',
      should: 'fall back to the oldest message, so a claim can never look fresher than its evidence',
      actual: result.claims[0]?.evidenceAt,
      expected: oldest,
    });
  });

  it('degrades to no claims when a pass throws', async () => {
    setupDb(messages(10));
    mockGenerateObject.mockRejectedValue(new Error('LLM error'));

    const { runDiscoveryPasses } = await import('../discovery-service');
    const result = await runDiscoveryPasses('user-with-error');

    assert({
      given: 'every discovery pass failing',
      should: 'return no claims rather than throwing',
      actual: result.claims,
      expected: [],
    });
  });

  it('takes no credit hold when there is too little conversation to read', async () => {
    setupDb([]);
    const { runDiscoveryPasses } = await import('../discovery-service');

    await runDiscoveryPasses('user-with-no-data');

    assert({
      given: 'a user with nothing to discover',
      should: 'not reserve credits for model calls that will never run',
      actual: mockReserve.mock.calls.length,
      expected: 0,
    });
  });

  it('sends temperature to a model that supports it', async () => {
    setupDb(messages(10));
    mockGenerateObject.mockResolvedValue({ object: { claims: [] }, usage: { inputTokens: 10, outputTokens: 5 } });

    const { runDiscoveryPasses } = await import('../discovery-service');
    await runDiscoveryPasses('user-temp');

    assert({
      given: 'a discovery model that lists temperature among its supported parameters',
      should: 'ask about the resolved model and send temperature on every pass',
      actual: {
        asked: mockSupportsTemperature.mock.calls[0],
        temperatures: mockGenerateObject.mock.calls.map(([opts]) => (opts as { temperature?: number }).temperature),
      },
      expected: { asked: ['z-ai/glm-5.3-flash', 'zai'], temperatures: [0.3, 0.3, 0.3] },
    });
  });

  it('omits temperature for a model that does not support it, so require_parameters routing cannot reject the call', async () => {
    setupDb(messages(10));
    mockSupportsTemperature.mockResolvedValue(false);
    mockGenerateObject.mockResolvedValue({ object: { claims: [] }, usage: { inputTokens: 10, outputTokens: 5 } });

    const { runDiscoveryPasses } = await import('../discovery-service');
    await runDiscoveryPasses('user-no-temp');

    assert({
      given: 'a discovery model without temperature support',
      should: 'send no temperature key on any pass',
      actual: mockGenerateObject.mock.calls.map(([opts]) => 'temperature' in (opts as object)),
      expected: [false, false, false],
    });
  });

  it('reserves once per pass — three holds, one per model call', async () => {
    setupDb(messages(10));
    mockGenerateObject.mockResolvedValue({ object: { claims: [] }, usage: { inputTokens: 10, outputTokens: 5 } });

    const { runDiscoveryPasses } = await import('../discovery-service');
    await runDiscoveryPasses('user-funded');

    assert({
      given: 'a user with enough conversation to read',
      should: 'take one hold for each of the three passes, on that user',
      actual: mockReserve.mock.calls.map(([userId]) => userId),
      expected: ['user-funded', 'user-funded', 'user-funded'],
    });
  });

  it('runs no model and charges nothing when the credit gate refuses', async () => {
    setupDb(messages(10));
    mockReserve.mockResolvedValue({ allowed: false, reason: 'out_of_credits' } as never);
    const { AIMonitoring } = await import('@pagespace/lib/monitoring/ai-monitoring');

    const { runDiscoveryPasses } = await import('../discovery-service');
    const result = await runDiscoveryPasses('user-in-debt');

    assert({
      given: 'a user whose balance the gate refuses',
      should: 'return no claims, say why, and never call a model or hold anything',
      actual: {
        result,
        modelCalls: mockGenerateObject.mock.calls.length,
        charges: vi.mocked(AIMonitoring.trackUsage).mock.calls.length,
        releases: mockReleaseMemoryHold.mock.calls.length,
      },
      expected: {
        result: { claims: [], orgIds: [], creditRefusal: 'out_of_credits' },
        modelCalls: 0,
        charges: 0,
        releases: 0,
      },
    });
  });

  it('settles each surviving pass on its own hold, even when a sibling pass throws', async () => {
    setupDb(messages(10));
    const { createAIProvider } = await import('@/lib/ai/core/provider-factory');
    vi.mocked(createAIProvider).mockRejectedValueOnce(new Error('provider lookup failed'));
    mockGenerateObject.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { object: { claims: [{ claim: 'c', evidence: 'e', occurrencesInWindow: 1 }] }, usage: { inputTokens: 10, outputTokens: 5 } };
    });
    const { AIMonitoring } = await import('@pagespace/lib/monitoring/ai-monitoring');

    const { runDiscoveryPasses } = await import('../discovery-service');
    const result = await runDiscoveryPasses('user-with-data');

    assert({
      given: 'one pass whose provider throws while the other two are still calling the model',
      should: 'reserve and settle exactly once for each surviving call, and keep their claims',
      actual: {
        reserves: mockReserve.mock.calls.length,
        settledHolds: vi.mocked(AIMonitoring.trackUsage).mock.calls.map(([usage]) => usage.holdId),
        releases: mockReleaseMemoryHold.mock.calls.length,
        claims: result.claims.length,
      },
      expected: { reserves: 2, settledHolds: ['hold-m', 'hold-m'], releases: 0, claims: 2 },
    });
  });

  it('a refusal on one pass keeps the paid-for passes\' claims and reports the refusal', async () => {
    setupDb(messages(10));
    mockReserve.mockResolvedValueOnce({ allowed: false, reason: 'out_of_credits' } as never);
    mockGenerateObject.mockResolvedValue({ object: { claims: [{ claim: 'c', evidence: 'e', occurrencesInWindow: 1 }] }, usage: { inputTokens: 10, outputTokens: 5 } });
    const { AIMonitoring } = await import('@pagespace/lib/monitoring/ai-monitoring');

    const { runDiscoveryPasses } = await import('../discovery-service');
    const result = await runDiscoveryPasses('user-running-low');

    assert({
      given: 'credit for two of the three passes',
      should: 'run and settle only the two, keep their claims, and name the refusal',
      actual: {
        modelCalls: mockGenerateObject.mock.calls.length,
        charges: vi.mocked(AIMonitoring.trackUsage).mock.calls.length,
        claims: result.claims.length,
        creditRefusal: result.creditRefusal,
      },
      expected: { modelCalls: 2, charges: 2, claims: 2, creditRefusal: 'out_of_credits' },
    });
  });
});

describe('runDiscoveryPasses — the credit gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReserve.mockImplementation(async () => ({ allowed: true as const, holdId: 'hold-m', walletId: 'w-root', release: mockReleaseMemoryHold }));
    mockGenerateObject.mockResolvedValue({
      object: { claims: [{ claim: 'c', evidence: 'e', occurrencesInWindow: 2 }] },
      usage: { inputTokens: 10, outputTokens: 5 },
    });
  });

  it('SPEND-1 (partial) an exhausted person\'s discovery calls no model, charges nothing, and stages no claims', async () => {
    setupDb(messages(10));
    mockReserve.mockResolvedValue({ allowed: false, reason: 'out_of_credits' } as never);
    const { AIMonitoring } = await import('@pagespace/lib/monitoring/ai-monitoring');
    const { runDiscoveryPasses } = await import('../discovery-service');

    const result = await runDiscoveryPasses('user-1');

    expect(result).toEqual({ claims: [], orgIds: [], creditRefusal: 'out_of_credits' });
    expect(mockGenerateObject).not.toHaveBeenCalled();
    expect(AIMonitoring.trackUsage).not.toHaveBeenCalled();
  });

  it('SPEND-8 (partial) each funded discovery pass reserves before its model call and settles once on that hold and wallet', async () => {
    setupDb(messages(10));
    const { AIMonitoring } = await import('@pagespace/lib/monitoring/ai-monitoring');
    const { runDiscoveryPasses } = await import('../discovery-service');

    await runDiscoveryPasses('user-1');

    const passes = mockGenerateObject.mock.calls.length;
    expect(passes).toBeGreaterThan(0);
    expect(mockReserve).toHaveBeenCalledTimes(passes);
    expect(AIMonitoring.trackUsage).toHaveBeenCalledTimes(passes);
    for (const [usage] of vi.mocked(AIMonitoring.trackUsage).mock.calls) {
      expect(usage).toMatchObject({ holdId: 'hold-m', walletId: 'w-root', source: 'memory' });
    }
    expect(mockReleaseMemoryHold).not.toHaveBeenCalled();
  });

  it('a pass whose model call fails releases its reservation', async () => {
    setupDb(messages(10));
    mockGenerateObject.mockRejectedValue(new Error('down'));
    const { AIMonitoring } = await import('@pagespace/lib/monitoring/ai-monitoring');
    const { runDiscoveryPasses } = await import('../discovery-service');

    const result = await runDiscoveryPasses('user-1');

    expect(result.claims).toEqual([]);
    expect(AIMonitoring.trackUsage).not.toHaveBeenCalled();
    expect(mockReleaseMemoryHold).toHaveBeenCalledTimes(mockGenerateObject.mock.calls.length);
  });
});
