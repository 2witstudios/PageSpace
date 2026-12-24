import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The runtime module wires the real DB-backed resolver deps and the
// session-anchored `acquireSandbox`. The DB client and the shared
// agent-sessions runtime are mocked so the module loads (and acquires) without
// a database or a Sprites SDK; `createResolveSandboxActorContext` is exercised
// with injected fakes and never touches the mocked defaults.
const {
  mockFindSessionForConversation,
  mockProvisionSessionSandbox,
  mockMeasureWarmSessionStorage,
  mockCheckSessionRuntimeGuardrail,
  mockRecordSessionActivity,
  mockEnsureGlobalSandboxSession,
  mockEnsureDriveSessionForConversation,
  mockGetConversation,
  mockIsLocalEnvsEnabled,
  mockFindEnvById,
  mockFindLocalByEnvId,
  mockResolveDriveEnvPayer,
  mockEnsureEnvironmentSession,
  mockResolveSandboxHostForSandboxId,
  mockCanRunCode,
  mockListGlobalAssistantEnvironments,
  mockFindOwnImagoHomeDriveId,
  mockExcludedDrives,
  mockEnsureHomeEnvForOwner,
} = vi.hoisted(() => ({
  mockIsLocalEnvsEnabled: vi.fn(() => true),
  mockResolveDriveEnvPayer: vi.fn(),
  mockEnsureEnvironmentSession: vi.fn(),
  mockResolveSandboxHostForSandboxId: vi.fn(),
  mockListGlobalAssistantEnvironments: vi.fn(async () => []),
  mockCanRunCode: vi.fn<(input: unknown) => Promise<{ ok: boolean; reason?: string }>>(async () => ({ ok: true })),
  mockFindEnvById: vi.fn(),
  mockFindLocalByEnvId: vi.fn(),
  mockFindSessionForConversation: vi.fn(),
  mockProvisionSessionSandbox: vi.fn(),
  mockMeasureWarmSessionStorage: vi.fn(async () => {}),
  mockCheckSessionRuntimeGuardrail: vi.fn(),
  mockRecordSessionActivity: vi.fn(),
  mockEnsureGlobalSandboxSession: vi.fn(),
  mockEnsureDriveSessionForConversation: vi.fn(),
  mockGetConversation: vi.fn(),
  mockFindOwnImagoHomeDriveId: vi.fn(),
  mockExcludedDrives: vi.fn(async () => new Set<string>()),
  mockEnsureHomeEnvForOwner: vi.fn(),
}));

vi.mock('@pagespace/lib/agents/imago-reach', () => ({ imagoExcludedDriveIds: mockExcludedDrives }));
vi.mock('@pagespace/db/db', () => ({ db: {} }));
// SEAT-9: the org's billing status is read for an org drive's tier; paid here (review #2761).
vi.mock('@pagespace/lib/organizations/status', () => ({ isOrgLapsedForDrive: vi.fn(async () => false) }));
vi.mock('@/lib/drive-envs/assistant-environment-default', async (original) => ({
  ...(await original<typeof import('@/lib/drive-envs/assistant-environment-default')>()),
  readAssistantEnvironmentDefault: async () => null,
}));
vi.mock('@/lib/agent-workspaces/agent-workspaces-runtime', () => ({
  findSessionForConversation: mockFindSessionForConversation,
  provisionSessionSandbox: mockProvisionSessionSandbox,
  ensureEnvironmentSession: mockEnsureEnvironmentSession,
  // Opportunistic storage measurement rides this path fire-and-forget. Stubbed
  // so the module loads; the assertions below deliberately do not await it,
  // which is the property that matters — a billing observation must never delay
  // or fail a tool call.
  measureWarmSessionStorage: mockMeasureWarmSessionStorage,
  ensureGlobalSandboxSession: mockEnsureGlobalSandboxSession,
  ensureHomeEnvForOwner: mockEnsureHomeEnvForOwner,
  ensureDriveSessionForConversation: mockEnsureDriveSessionForConversation,
}));
vi.mock('@/lib/ai/core/imago-agent-context', () => ({
  findOwnImagoHomeDriveId: mockFindOwnImagoHomeDriveId,
}));
vi.mock('@/lib/repositories/conversation-repository', () => ({
  conversationRepository: { getConversation: mockGetConversation },
}));
vi.mock('@pagespace/lib/services/sandbox/quota', () => ({
  acquireCodeExecutionSlot: vi.fn(() => true),
  releaseCodeExecutionSlot: vi.fn(),
  checkSessionRuntimeGuardrail: mockCheckSessionRuntimeGuardrail,
  recordSessionActivity: mockRecordSessionActivity,
}));
vi.mock('@pagespace/lib/services/drive-envs/local-envs-enabled', () => ({ isLocalEnvsEnabled: mockIsLocalEnvsEnabled }));
vi.mock('@pagespace/lib/services/sandbox/can-run-code', async (orig) => ({
  ...(await orig<typeof import('@pagespace/lib/services/sandbox/can-run-code')>()),
  canRunCode: mockCanRunCode,
}));
vi.mock('@/lib/agent-workspaces/sandbox-host-registry', () => ({
  resolveSandboxHostForSandboxId: mockResolveSandboxHostForSandboxId,
}));
vi.mock('@/lib/drive-envs/drive-envs-runtime', () => ({
  gateLocalEnvBind: async () => ({ ok: true }),
  getDriveEnvStore: async () => ({ findById: mockFindEnvById, findLocalByEnvId: mockFindLocalByEnvId }),
  listGlobalAssistantEnvironments: mockListGlobalAssistantEnvironments,
  resolveDriveEnvPayer: mockResolveDriveEnvPayer,
}));
vi.mock('@pagespace/lib/services/sandbox/sandbox-billing', () => ({
  defaultSandboxBillingDeps: {
    resolveCharge: vi.fn(),
    gate: vi.fn(),
    trackUsage: vi.fn(),
    releaseHold: vi.fn(),
  },
}));

import {
  createResolveSandboxActorContext,
  buildRealSandboxRunDeps,
  buildSandboxTools,
  productionResolveEnvironmentTarget,
  productionListReachableEnvironments,
  ownSandboxTarget,
  type ResolveSandboxActorContextDeps,
} from '../sandbox-tools-runtime';
import { ENV_UNREACHABLE_MESSAGE } from '@pagespace/lib/env-bridge/decide-env-reach';
import type { ToolExecutionContext } from '../../core/types';
import { runBashInSandbox, type AcquireSandboxRequest } from '@pagespace/lib/services/sandbox/tool-runners';
import type { AgentSessionRecord } from '@pagespace/lib/services/agent-workspaces/agent-workspaces-store';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

/** The acting user every leaf C/D case below runs as. */
const U1 = credentialActor('u1', null);

function makeDeps(overrides: Partial<ResolveSandboxActorContextDeps> = {}): ResolveSandboxActorContextDeps {
  return {
    findDrive: async () => ({ ownerId: 'tenant-1', orgId: null }),
    findPageDriveId: async () => undefined,
    resolveAssistant: async () => null,
    findUser: async () => ({ subscriptionTier: 'pro' }),
    getActorInfo: async () => ({ actorEmail: 'u1@example.com', actorDisplayName: 'User One' }),
    findSessionForConversation: async () => null,
    ...overrides,
  };
}

const baseGlobalContext: ToolExecutionContext = {
  userId: 'u1', accessActor: credentialActor('u1', null),
  conversationId: 'conv-1',
  chatSource: { type: 'global' },
};

const basePageContext: ToolExecutionContext = {
  userId: 'u1', accessActor: credentialActor('u1', null),
  conversationId: 'conv-1',
  chatSource: { type: 'page', agentPageId: 'page-agent-1' },
};

describe('resolveSandboxActorContext', () => {
  describe('given no context (unauthenticated)', () => {
    it('should return an authentication error', async () => {
      const resolve = createResolveSandboxActorContext(makeDeps());
      const result = await resolve(undefined);
      expect('error' in result).toBe(true);
      if (!('error' in result)) return;
      expect(result.error).toContain('Code execution requires an authenticated user.');
    });
  });

  describe('given userId present but no conversationId', () => {
    it('should return a conversation error', async () => {
      const context: ToolExecutionContext = { userId: 'u1', accessActor: credentialActor('u1', null), chatSource: { type: 'global' } };
      const resolve = createResolveSandboxActorContext(makeDeps());
      const result = await resolve(context);
      expect('error' in result).toBe(true);
      if (!('error' in result)) return;
      expect(result.error).toContain('Code execution requires a conversation.');
    });
  });

  describe('given chatSource type "page" and currentDrive present', () => {
    it('should resolve with driveId and tenantId from drive ownerId', async () => {
      const context: ToolExecutionContext = {
        ...basePageContext,
        locationContext: { currentDrive: { id: 'd1', name: 'Drive 1', slug: 'drive-1' } },
      };
      const resolve = createResolveSandboxActorContext(
        makeDeps({ findDrive: async () => ({ ownerId: 'owner-1', orgId: null }) }),
      );
      const result = await resolve(context);
      expect('error' in result).toBe(false);
      if ('error' in result) return;
      expect(result.driveId).toBe('d1');
      expect(result.tenantId).toBe('owner-1');
    });

    it("WAL-9 (partial) an ORG drive's quota tier is the org's, not the free-tier lead's own plan", async () => {
      const context: ToolExecutionContext = {
        ...basePageContext,
        locationContext: { currentDrive: { id: 'd1', name: 'Drive 1', slug: 'drive-1' } },
      };
      const resolve = createResolveSandboxActorContext(
        makeDeps({
          findDrive: async () => ({ ownerId: 'free-lead', orgId: 'org-northwind' }),
          findUser: async () => ({ subscriptionTier: 'free' }),
        }),
      );
      const result = await resolve(context);
      if ('error' in result) throw new Error(result.error);
      expect(result.tier).toBe('business');
      // The Sprite tenant stays the lead: tenancy is isolation, not billing.
      expect(result.tenantId).toBe('free-lead');
    });

    it("should resolve the quota tier from the PAYER (drive owner), not the actor (review #2326)", async () => {
      // A free-tier collaborator in a Pro-owned drive: every quota check
      // downstream (`isSandboxAvailable` + the concurrency ceiling) consumes
      // ctx.tier, so loading the actor's own tier here denied the very access
      // the payer-based eligibility gate had just granted.
      const context: ToolExecutionContext = {
        ...basePageContext,
        locationContext: { currentDrive: { id: 'd1', name: 'Drive 1', slug: 'drive-1' } },
      };
      const tierLookups: string[] = [];
      const resolve = createResolveSandboxActorContext(
        makeDeps({
          findDrive: async () => ({ ownerId: 'owner-1', orgId: null }),
          findUser: async (userId) => {
            tierLookups.push(userId);
            return userId === 'owner-1'
              ? { subscriptionTier: 'pro' }
              : { subscriptionTier: 'free' };
          },
        }),
      );
      const result = await resolve(context);
      expect('error' in result).toBe(false);
      if ('error' in result) return;
      expect(result.tier).toBe('pro');
      expect(tierLookups).toEqual(['owner-1']);
    });
  });

  describe('given chatSource type "global" bound to a session whose drive is not found in DB', () => {
    it('should return an active drive error (fail closed)', async () => {
      const resolve = createResolveSandboxActorContext(
        makeDeps({
          findSessionForConversation: async () => ({ driveId: 'd-missing', ownerId: 'owner-2' }),
          findDrive: async () => undefined,
        }),
      );
      const result = await resolve(baseGlobalContext);
      expect('error' in result).toBe(true);
      if (!('error' in result)) return;
      expect(result.error).toContain('Code execution requires an active drive.');
    });
  });

  describe('given chatSource type "global" and no currentDrive', () => {
    it('should resolve successfully with driveId undefined and tenantId equal to userId', async () => {
      const resolve = createResolveSandboxActorContext(makeDeps());
      const result = await resolve(baseGlobalContext);
      expect('error' in result).toBe(false);
      if ('error' in result) return;
      expect(result.userId).toBe('u1');
      expect(result.tenantId).toBe('u1');
      expect(result.driveId).toBeUndefined();
      expect(result.conversationId).toBe('conv-1');
      expect(result.actorEmail).toBe('u1@example.com');
    });
  });

  describe('given chatSource type "page" and no currentDrive', () => {
    it('should return error containing "Code execution requires an active drive."', async () => {
      const resolve = createResolveSandboxActorContext(makeDeps());
      const result = await resolve(basePageContext);
      expect('error' in result).toBe(true);
      if (!('error' in result)) return;
      expect(result.error).toContain('Code execution requires an active drive.');
    });
  });

  describe('given chatSource type "page", no currentDrive, and agent page has a drive', () => {
    it('should resolve driveId from the agent page before applying the drive tenant lookup', async () => {
      const seenDriveIds: string[] = [];
      const resolve = createResolveSandboxActorContext(
        makeDeps({
          findPageDriveId: async (pageId) => pageId === 'page-agent-1' ? 'drive-from-page' : undefined,
          findDrive: async (driveId) => {
            seenDriveIds.push(driveId);
            return { ownerId: 'tenant-from-page-drive', orgId: null };
          },
        }),
      );

      const result = await resolve(basePageContext);

      expect('error' in result).toBe(false);
      if ('error' in result) return;
      expect(result.driveId).toBe('drive-from-page');
      expect(result.tenantId).toBe('tenant-from-page-drive');
      expect(seenDriveIds).toEqual(['drive-from-page']);
    });
  });

  describe("given the owner's own Imago conversation, unbound, with another drive in view (IMG-10.10)", () => {
    it('should pay from the Home drive provisioning will mint its session in, never the location drive', async () => {
      const context: ToolExecutionContext = {
        ...basePageContext,
        locationContext: { currentDrive: { id: 'd-other', name: 'Other', slug: 'other' } },
      };
      const seenDriveIds: string[] = [];
      const resolve = createResolveSandboxActorContext(
        makeDeps({
          resolveAssistant: async () => ({ kind: 'imago', homeDriveId: 'home-u1', agentPageId: 'page-agent-1' }),
          findDrive: async (driveId) => {
            seenDriveIds.push(driveId);
            return { ownerId: 'u1', orgId: null };
          },
        }),
      );

      const result = await resolve(context);

      expect('error' in result).toBe(false);
      if ('error' in result) return;
      expect(result).toMatchObject({ driveId: 'home-u1', tenantId: 'u1', ownerId: 'u1' });
      expect(seenDriveIds).toEqual(['home-u1']);
    });

    it("given someone else's agent page (no Imago of this user), should keep the location drive as before", async () => {
      const context: ToolExecutionContext = {
        ...basePageContext,
        locationContext: { currentDrive: { id: 'd-other', name: 'Other', slug: 'other' } },
      };
      const resolve = createResolveSandboxActorContext(makeDeps({ findDrive: async () => ({ ownerId: 'tenant-other', orgId: null }) }));

      const result = await resolve(context);

      expect('error' in result).toBe(false);
      if ('error' in result) return;
      expect(result).toMatchObject({ driveId: 'd-other', tenantId: 'tenant-other' });
    });
  });

  describe('given chatSource type "global" and currentDrive present but NO bound session', () => {
    it('ignores the location drive — the payer is this user, whose auto-spawned session is driveless (review #2326)', async () => {
      // A free-tier user merely VISITING a Pro-owned drive must not be gated
      // eligible against the drive owner: `ensureGlobalSandboxSession` spawns
      // the conversation's session with `driveId: null`, so provisioning
      // resolves THIS USER as the payer — and conversely, a paid user
      // visiting a free-owned drive funds their own driveless session fine.
      const context: ToolExecutionContext = {
        ...baseGlobalContext,
        locationContext: {
          currentDrive: { id: 'd1', name: 'My Drive', slug: 'my-drive' },
        },
      };
      const tierLookups: string[] = [];
      const resolve = createResolveSandboxActorContext(
        makeDeps({
          findDrive: async () => {
            throw new Error('must not consult the location drive for an unbound global conversation');
          },
          findUser: async (userId) => {
            tierLookups.push(userId);
            return { subscriptionTier: 'pro' };
          },
        }),
      );
      const result = await resolve(context);
      expect('error' in result).toBe(false);
      if ('error' in result) return;
      expect(result.driveId).toBeUndefined();
      expect(result.tenantId).toBe('u1');
      expect(result.ownerId).toBe('u1');
      expect(tierLookups).toEqual(['u1']);
    });
  });

  describe('given chatSource type "page" BOUND to a DRIVELESS Global session', () => {
    it("pays as the session's owner, not the agent's drive owner (review #2326)", async () => {
      // A global session may host any accessible agent
      // (create-conversation-in-workspace.ts), and provisioning authorizes the
      // SESSION's coordinates — deriving the payer from the agent/location
      // drive here diverged from what provisioning would actually decide.
      const context: ToolExecutionContext = {
        ...basePageContext,
        locationContext: { currentDrive: { id: 'd-agent', name: 'Agent Drive', slug: 'agent-drive' } },
      };
      const resolve = createResolveSandboxActorContext(
        makeDeps({
          findSessionForConversation: async () => ({ driveId: null, ownerId: 'session-owner' }),
          findDrive: async () => {
            throw new Error('must not consult a drive for a driveless bound session');
          },
        }),
      );
      const result = await resolve(context);
      expect('error' in result).toBe(false);
      if ('error' in result) return;
      expect(result.driveId).toBeUndefined();
      expect(result.tenantId).toBe('session-owner');
      expect(result.ownerId).toBe('session-owner');
    });
  });

  describe('given chatSource type "global" BOUND to a drive-scoped session', () => {
    it("resolves the session's own drive and pays as its owner, regardless of location (review #2326)", async () => {
      const context: ToolExecutionContext = {
        ...baseGlobalContext,
        locationContext: {
          currentDrive: { id: 'd-elsewhere', name: 'Elsewhere', slug: 'elsewhere' },
        },
      };
      const consultedDrives: string[] = [];
      const resolve = createResolveSandboxActorContext(
        makeDeps({
          findSessionForConversation: async () => ({ driveId: 'd-session', ownerId: 'session-owner' }),
          findDrive: async (driveId) => {
            consultedDrives.push(driveId);
            return { ownerId: 'session-drive-owner', orgId: null };
          },
        }),
      );
      const result = await resolve(context);
      expect('error' in result).toBe(false);
      if ('error' in result) return;
      expect(result.driveId).toBe('d-session');
      expect(result.tenantId).toBe('session-drive-owner');
      expect(result.ownerId).toBe('session-owner');
      expect(consultedDrives).toEqual(['d-session']);
    });
  });

  describe('given a session started IN an environment', () => {
    const MAC = { envId: 'env_mac', name: 'Mac Studio', substrate: 'local' as const, machineLabel: 'jono-macstudio' };

    it('carries the bound environment on the context, so the own sandbox can say where it runs', async () => {
      const looked: string[] = [];
      const resolve = createResolveSandboxActorContext(
        makeDeps({
          findSessionForConversation: async () => ({ driveId: null, ownerId: 'u1', envId: 'env_mac' }),
          findSessionEnvironment: async (envId) => {
            looked.push(envId);
            return MAC;
          },
        }),
      );
      const result = await resolve(baseGlobalContext);
      expect('error' in result).toBe(false);
      if ('error' in result) return;
      expect(result.sessionEnvironment).toEqual(MAC);
      expect(looked).toEqual(['env_mac']);
    });

    it('describes the own sandbox generically, never refusing, when the environment read fails', async () => {
      const resolve = createResolveSandboxActorContext(
        makeDeps({
          findSessionForConversation: async () => ({ driveId: null, ownerId: 'u1', envId: 'env_mac' }),
          findSessionEnvironment: async () => {
            throw new Error('db down');
          },
        }),
      );
      const result = await resolve(baseGlobalContext);
      expect('error' in result).toBe(false);
      if ('error' in result) return;
      expect(result.sessionEnvironment).toBeUndefined();
    });

    it('never looks one up for an ephemeral session', async () => {
      const resolve = createResolveSandboxActorContext(
        makeDeps({
          findSessionForConversation: async () => ({ driveId: null, ownerId: 'u1', envId: null }),
          findSessionEnvironment: async () => {
            throw new Error('must not read an environment for an unbound session');
          },
        }),
      );
      const result = await resolve(baseGlobalContext);
      if ('error' in result) throw new Error(result.error);
      expect(result.sessionEnvironment).toBeUndefined();
    });

    it('names the own sandbox target after the bound environment', () => {
      expect(ownSandboxTarget({ conversationId: 'conv-1', sessionEnvironment: MAC }).label).toMatch(/"Mac Studio": the person's own computer \(jono-macstudio\)/);
      expect(ownSandboxTarget({ conversationId: 'conv-1' }).label).toBe("This conversation's own sandbox");
    });
  });

  describe('turnId stamping (Sprites Platform Alignment 5-2)', () => {
    // Deliberately fresh, standalone context objects per test (not the shared
    // module-level `baseGlobalContext`, which sibling tests above mutate
    // in-place via stamping — reusing it here would leak a turnId across
    // tests and defeat the very thing being asserted).
    function freshGlobalContext(): ToolExecutionContext {
      return { userId: 'u1', accessActor: credentialActor('u1', null), conversationId: 'conv-1', chatSource: { type: 'global' } };
    }

    it('stamps a turnId onto the resolved ctx when the raw context has none yet', async () => {
      const resolve = createResolveSandboxActorContext(makeDeps());
      const result = await resolve(freshGlobalContext());
      expect('error' in result).toBe(false);
      if ('error' in result) return;
      expect(result.turnId).toBeTruthy();
    });

    it('reuses the SAME turnId across multiple tool calls sharing one context object (one streamText run)', async () => {
      const resolve = createResolveSandboxActorContext(makeDeps());
      const sharedContext = freshGlobalContext();

      const first = await resolve(sharedContext);
      const second = await resolve(sharedContext);

      expect('error' in first).toBe(false);
      expect('error' in second).toBe(false);
      if ('error' in first || 'error' in second) return;
      expect(first.turnId).toBe(second.turnId);
      // The stamp is visible on the raw context too — later non-sandbox code
      // paths reading it (or a second resolve call) see the same value.
      expect(sharedContext.turnId).toBe(first.turnId);
    });

    it('mints a DIFFERENT turnId for a different context object (a new streamText run)', async () => {
      const resolve = createResolveSandboxActorContext(makeDeps());
      const first = await resolve(freshGlobalContext());
      const second = await resolve(freshGlobalContext());
      expect('error' in first).toBe(false);
      expect('error' in second).toBe(false);
      if ('error' in first || 'error' in second) return;
      expect(first.turnId).not.toBe(second.turnId);
    });
  });
});

// The SESSION-anchored acquisition (THE HANDLE SOURCE): `conversationId` IS the
// session id, `ensureSession` + `provisionSessionSandbox` are the one shared
// provisioning path, and the continuous-runtime guardrail is keyed by the
// session id — the exact discipline the deleted machine path keyed by page id.
describe('buildRealSandboxRunDeps.acquireSandbox (session-anchored)', () => {
  function makeSessionRecord(overrides: Partial<AgentSessionRecord> = {}): AgentSessionRecord {
    const now = new Date('2026-06-01T00:00:00Z');
    return {
      id: 'ses-1',
      ownerId: 'u1',
      driveId: 'd1',
      name: null,
      // Ephemeral session — owns its own Sprite, not bound to a drive env.
      envId: null,
      spriteKey: null,
      sandboxId: null,
      spriteInstanceId: null,
      egressPolicyToken: null,
      teardownRequestedAt: null,
      spriteTornDownAt: null,
      storageLastBilledAt: now,
      storageMeasuredBytes: null,
      storageMeasuredAt: null,
      lastActiveAt: null,
      endedAt: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
  }

  const sessionRecord = makeSessionRecord();

  function baseInput(overrides: Partial<AcquireSandboxRequest> = {}): AcquireSandboxRequest {
    return {
      tenantId: 't1',
      driveId: 'd1',
      userId: 'u1',
      agentPageId: 'agent-1',
      conversationId: 'conv-1',
      // Every real call carries a RESOLVED target (leaf C): the tool factory
      // sets it, and `acquireSandbox` refuses without one.
      environment: { id: 'conv-1', kind: 'conversation', label: "This conversation's own sandbox", driveId: 'd1' },
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckSessionRuntimeGuardrail.mockReturnValue({ allowed: true });
    mockFindSessionForConversation.mockResolvedValue(sessionRecord);
    mockProvisionSessionSandbox.mockResolvedValue({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' });
    // Most tests in this block exercise a PAGE conversation (`baseInput` sets
    // `agentPageId`) — page conversations never auto-provision, so the default
    // here matches that and the global-only tests below override it.
    mockGetConversation.mockResolvedValue({ type: 'page' });
    mockEnsureGlobalSandboxSession.mockResolvedValue({ ok: false, reason: 'no_session' });
  });

  it('should WIRE the activity-feed seam — an unwired optional dep is a silently dead feature', async () => {
    // `notifyShellActivity` is optional on `SandboxRunDeps`, and the runner
    // no-ops when it is absent. That is precisely how this feature spent the
    // whole rebuild dead: the realtime handler was implemented, tested and
    // wired with real deps, its doc said "apps/web posts here after a
    // successful bash run" — and nothing here supplied the dep, so nothing ever
    // posted. Deleting the wiring line passed every other test in this file.
    //
    // Asserting presence rather than behaviour is the point: the behaviour is
    // covered in `tool-runners`, and the only thing that was ever missing was
    // the connection between the two.
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    expect(typeof deps.notifyShellActivity).toBe('function');
  });

  it('should measure against the ACQUIRED sandbox\'s generation, not whatever the row says later', async () => {
    // The storage CAS is only as good as the id handed to it. This seam is fed
    // the sandbox the tool run ALREADY acquired, and the measurement is
    // fire-and-forget — so between acquiring it and persisting, the session can
    // be torn down and re-provisioned. Reading the instance from the session row
    // at persist time would then name generation B while `du` walked A's disk,
    // and the CAS would "succeed" against B with A's bytes: the exact write the
    // CAS exists to reject, waved through by its own guard.
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    expect(typeof deps.measureStorage).toBe('function');

    const sandbox = {
      spriteInstanceId: 'instance-A',
      runCommand: vi.fn(async () => ({ exitCode: 0, stdout: '1\t/workspace', stderr: '' })),
    };
    await deps.measureStorage!({ sandbox: sandbox as never, workspaceId: 'conv-1' });

    const [call] = mockMeasureWarmSessionStorage.mock.calls as unknown as [
      [{ workspaceId: string; attach: () => Promise<{ spriteInstanceId: string | null } | null> }],
    ];
    expect(call[0].workspaceId).toBe('conv-1');
    const attached = await call[0].attach();
    expect(attached?.spriteInstanceId).toBe('instance-A');
  });

  it('given no conversationId, should fail as provision_failed/missing_conversation_id without touching the session runtime', async () => {
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    const result = await deps.acquireSandbox(baseInput({ conversationId: undefined }));
    expect(result).toEqual({ ok: false, reason: 'provision_failed', cause: 'missing_conversation_id' });
    expect(mockFindSessionForConversation).not.toHaveBeenCalled();
    expect(mockProvisionSessionSandbox).not.toHaveBeenCalled();
    expect(mockCheckSessionRuntimeGuardrail).not.toHaveBeenCalled();
  });

  it('given the runtime guardrail denies, should short-circuit BEFORE provisioning — keyed by the SESSION id', async () => {
    mockCheckSessionRuntimeGuardrail.mockReturnValue({ allowed: false, reason: 'session_runtime_exceeded' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    const result = await deps.acquireSandbox(baseInput());
    expect(result).toEqual({ ok: false, reason: 'session_runtime_exceeded' });
    // One runtime budget per WORKSPACE, however many threads work in it.
    expect(mockCheckSessionRuntimeGuardrail).toHaveBeenCalledWith({
      workspaceId: 'ses-1',
      now: expect.any(Number),
    });
    expect(mockProvisionSessionSandbox).not.toHaveBeenCalled();
    expect(mockRecordSessionActivity).not.toHaveBeenCalled();
  });

  it('given a PAGE conversation with NO session, should DENY — page agents still require an explicit "New session" spawn', async () => {
    // Per-conversation minting is exactly the conflation the session model
    // removed; it is what made panes unable to share a sandbox. Page agents
    // never auto-provision — only the global-assistant case below does.
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue({ type: 'page' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    const result = await deps.acquireSandbox(baseInput());
    expect(result).toEqual({ ok: false, reason: 'no_session' });
    expect(mockEnsureGlobalSandboxSession).not.toHaveBeenCalled();
    expect(mockProvisionSessionSandbox).not.toHaveBeenCalled();
    expect(mockRecordSessionActivity).not.toHaveBeenCalled();
  });

  it("given the owner's own Imago conversation with NO session, should auto-provision one in its Home drive, as the global assistant's is (IMG-10.10)", async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue({ type: 'page', contextId: 'imago-page', isActive: true, userId: 'u1' });
    mockFindOwnImagoHomeDriveId.mockResolvedValue('home-u1');
    mockEnsureDriveSessionForConversation.mockResolvedValue({ ok: true, session: sessionRecord });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    const result = await deps.acquireSandbox(baseInput({ agentPageId: 'imago-page' }));
    expect(mockFindOwnImagoHomeDriveId).toHaveBeenCalledWith('u1', 'imago-page');
    expect(mockEnsureDriveSessionForConversation).toHaveBeenCalledWith('conv-1', credentialActor('u1', null), 'home-u1', 'Imago', 'home', { requireHome: true });
    expect(mockProvisionSessionSandbox).toHaveBeenCalledWith(sessionRecord, credentialActor('u1', null));
    expect(result).toMatchObject({ ok: true, sandboxId: 'sbx-1' });
  });

  it("given a page conversation on someone else's Imago, or another user's conversation, should DENY like any page agent", async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockFindOwnImagoHomeDriveId.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue({ type: 'page', contextId: 'imago-page', isActive: true, userId: 'u1' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    expect(await deps.acquireSandbox(baseInput())).toEqual({ ok: false, reason: 'no_session' });

    mockFindOwnImagoHomeDriveId.mockResolvedValue('home-u2');
    mockGetConversation.mockResolvedValue({ type: 'page', contextId: 'imago-page', isActive: true, userId: 'u2' });
    expect(await deps.acquireSandbox(baseInput())).toEqual({ ok: false, reason: 'no_session' });
    expect(mockEnsureDriveSessionForConversation).not.toHaveBeenCalled();
  });

  it('given a GLOBAL conversation with NO session, should auto-provision one and proceed to provision its sandbox', async () => {
    // The default Global Assistant chat is always minted session-less and
    // nothing else ever claims it — restore the pre-refactor "own machine"
    // parity by auto-provisioning a REAL session the first time it's needed,
    // through the exact same spawn+claim primitive a manual "New session"
    // spawn uses.
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue({ type: 'global', userId: 'u1', isActive: true });
    mockEnsureGlobalSandboxSession.mockResolvedValue({ ok: true, session: sessionRecord });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    const result = await deps.acquireSandbox(baseInput({ agentPageId: undefined }));
    expect(mockEnsureGlobalSandboxSession).toHaveBeenCalledWith('conv-1', expect.objectContaining({ userId: 'u1' }), undefined, {});
    expect(mockProvisionSessionSandbox).toHaveBeenCalledWith(sessionRecord, expect.objectContaining({ userId: 'u1' }));
    expect(result).toMatchObject({ ok: true, sandboxId: 'sbx-1' });
  });


  it('given a GLOBAL conversation whose auto-provisioning was ATTEMPTED and failed (any reason), should DENY as provision_failed with that reason as the cause — never the plain no_session', async () => {
    // Once an attempt was made, "no_session" alone would be misleading (it
    // reads as "nothing was ever tried"); provision_failed/cause names WHY.
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue({ type: 'global', userId: 'u1', isActive: true });
    mockEnsureGlobalSandboxSession.mockResolvedValue({ ok: false, reason: 'spawn_failed' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    const result = await deps.acquireSandbox(baseInput({ agentPageId: undefined }));
    expect(result).toEqual({ ok: false, reason: 'provision_failed', cause: 'spawn_failed' });
    expect(mockProvisionSessionSandbox).not.toHaveBeenCalled();
    expect(mockRecordSessionActivity).not.toHaveBeenCalled();
  });

  it('given a GLOBAL conversation with NO session, and the owner is at their session cap, should DENY with the specific session_limit_reached cause', async () => {
    // A distinct, actionable denial ("end an existing session first") —
    // collapsing it into the generic no_session message would tell an agent
    // at its owner's session cap to do something that can't help.
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue({ type: 'global', userId: 'u1', isActive: true });
    mockEnsureGlobalSandboxSession.mockResolvedValue({ ok: false, reason: 'session_limit_reached' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    const result = await deps.acquireSandbox(baseInput({ agentPageId: undefined }));
    expect(result).toEqual({ ok: false, reason: 'provision_failed', cause: 'session_limit_reached' });
    expect(mockProvisionSessionSandbox).not.toHaveBeenCalled();
    expect(mockRecordSessionActivity).not.toHaveBeenCalled();
  });

  it('given two conversations bound to ONE session, both should acquire the SAME sandbox', async () => {
    // R0's payoff test at the tool layer: sandbox sharing is structural. Both
    // threads resolve one session row, and provisioning folds ITS id — so both
    // acquisitions name one sandboxId with no shared id threaded anywhere.
    mockProvisionSessionSandbox.mockResolvedValue({ ok: true, sandboxId: 'sbx-shared', resumed: true, workspaceId: 'ws-1' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });

    const a = await deps.acquireSandbox(baseInput({ conversationId: 'conv-a' }));
    const b = await deps.acquireSandbox(baseInput({ conversationId: 'conv-b' }));

    expect(a).toMatchObject({ ok: true, sandboxId: 'sbx-shared' });
    expect(b).toMatchObject({ ok: true, sandboxId: 'sbx-shared' });
    expect(mockFindSessionForConversation.mock.calls).toEqual([['conv-a'], ['conv-b']]);
    // Both provisions received the SAME session row — the structural share.
    expect(mockProvisionSessionSandbox).toHaveBeenNthCalledWith(1, sessionRecord, expect.objectContaining({ userId: 'u1' }));
    expect(mockProvisionSessionSandbox).toHaveBeenNthCalledWith(2, sessionRecord, expect.objectContaining({ userId: 'u1' }));
  });

  it('given provisioning is denied as not_authorized, should map to the runners\' no_drive_access vocabulary', async () => {
    mockProvisionSessionSandbox.mockResolvedValue({ ok: false, reason: 'denied', denial: 'not_authorized' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    const result = await deps.acquireSandbox(baseInput());
    expect(result).toEqual({ ok: false, reason: 'no_drive_access' });
    expect(mockRecordSessionActivity).not.toHaveBeenCalled();
  });

  it('given provisioning is denied because the payer is out of credits, should say so', async () => {
    mockProvisionSessionSandbox.mockResolvedValue({ ok: false, reason: 'denied', denial: 'not_authorized', detail: 'no_credits' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    expect(await deps.acquireSandbox(baseInput())).toEqual({ ok: false, reason: 'no_credits' });
  });

  it('given provisioning is denied for any other reason, should map to provision_failed with the denial as the cause', async () => {
    mockProvisionSessionSandbox.mockResolvedValue({ ok: false, reason: 'denied', denial: 'session_torn_down' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    const result = await deps.acquireSandbox(baseInput());
    expect(result).toEqual({ ok: false, reason: 'provision_failed', cause: 'session_torn_down' });
  });

  it('given a non-denial provisioning failure, should map to provision_failed preferring the detail as the cause', async () => {
    mockProvisionSessionSandbox.mockResolvedValue({ ok: false, reason: 'race_lost', detail: 'cas beaten' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    const result = await deps.acquireSandbox(baseInput());
    expect(result).toEqual({ ok: false, reason: 'provision_failed', cause: 'cas beaten' });
  });

  it('given a non-denial provisioning failure without detail, should fall back to the reason as the cause', async () => {
    mockProvisionSessionSandbox.mockResolvedValue({ ok: false, reason: 'egress_denied' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    const result = await deps.acquireSandbox(baseInput());
    expect(result).toEqual({ ok: false, reason: 'provision_failed', cause: 'egress_denied' });
  });

  it('given a successful provision, should return the sandbox with pageId = the agent page and record activity keyed by the session id', async () => {
    mockProvisionSessionSandbox.mockResolvedValue({ ok: true, sandboxId: 'sbx-1', resumed: true, workspaceId: 'ws-1' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    const result = await deps.acquireSandbox(baseInput());
    expect(result).toEqual({ ok: true, sandboxId: 'sbx-1', resumed: true, workspaceId: 'ses-1', pageId: 'agent-1' });
    expect(mockFindSessionForConversation).toHaveBeenCalledWith('conv-1');
    expect(mockProvisionSessionSandbox).toHaveBeenCalledWith(sessionRecord, expect.objectContaining({ userId: 'u1' }));
    expect(mockRecordSessionActivity).toHaveBeenCalledWith({
      workspaceId: 'ses-1',
      now: expect.any(Number),
    });
  });

  it('given no agentPageId (a global-assistant conversation), should return no pageId', async () => {
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });
    const result = await deps.acquireSandbox(baseInput({ agentPageId: undefined, driveId: undefined }));
    expect(result).toEqual({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ses-1', pageId: undefined });
    expect(mockFindSessionForConversation).toHaveBeenCalledWith('conv-1');
  });
});

// Billing attribution resolve (issue #2260): a CHEAP session-row read (no
// provisioning) so `withMachineBilling` can resolve the payer from the
// SESSION's own driveId/ownerId before gating — never from the caller's
// surface drive/tenant.
describe('buildRealSandboxRunDeps.resolveBillingSession', () => {
  function makeSessionRecord(overrides: Partial<AgentSessionRecord> = {}): AgentSessionRecord {
    const now = new Date('2026-06-01T00:00:00Z');
    return {
      id: 'ses-1',
      ownerId: 'u1',
      driveId: 'd1',
      name: null,
      // Ephemeral session — owns its own Sprite, not bound to a drive env.
      envId: null,
      spriteKey: null,
      sandboxId: null,
      spriteInstanceId: null,
      egressPolicyToken: null,
      teardownRequestedAt: null,
      spriteTornDownAt: null,
      storageLastBilledAt: now,
      storageMeasuredBytes: null,
      storageMeasuredAt: null,
      lastActiveAt: null,
      endedAt: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resolves the session's own driveId/ownerId — NOT ctx.tenantId/ctx.driveId, which may be a different drive entirely", async () => {
    mockFindSessionForConversation.mockResolvedValue(
      makeSessionRecord({ id: 'shared-session-1', driveId: 'session-own-drive', ownerId: 'session-own-owner' }),
    );
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });

    const result = await deps.resolveBillingSession?.({
      userId: 'u1',
      tenantId: 'surface-tenant-should-never-be-used',
      driveId: 'surface-drive-should-never-be-used',
      conversationId: 'conv-1',
      actorEmail: 'u1@example.com',
      tier: 'pro',
    });

    expect(result).toEqual({ workspaceId: 'shared-session-1', driveId: 'session-own-drive', ownerId: 'session-own-owner' });
    expect(mockFindSessionForConversation).toHaveBeenCalledWith('conv-1');
  });

  it('given a global-assistant session (null driveId), resolves driveId null and the session ownerId', async () => {
    mockFindSessionForConversation.mockResolvedValue(makeSessionRecord({ driveId: null, ownerId: 'global-owner-1' }));
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });

    const result = await deps.resolveBillingSession?.({
      userId: 'u1',
      tenantId: 'u1',
      conversationId: 'conv-1',
      actorEmail: 'u1@example.com',
      tier: 'pro',
    });

    expect(result).toEqual({ workspaceId: 'ses-1', driveId: null, ownerId: 'global-owner-1' });
  });

  it('given no conversationId, resolves null WITHOUT touching the session runtime', async () => {
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });

    const result = await deps.resolveBillingSession?.({
      userId: 'u1',
      tenantId: 'u1',
      conversationId: undefined as unknown as string,
      actorEmail: 'u1@example.com',
      tier: 'pro',
    });

    expect(result).toBeNull();
    expect(mockFindSessionForConversation).not.toHaveBeenCalled();
  });

  it('given a PAGE conversation with no session yet, resolves null (page agents never auto-provision)', async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue({ type: 'page' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });

    const result = await deps.resolveBillingSession?.({
      userId: 'u1',
      tenantId: 'u1',
      conversationId: 'conv-legacy',
      actorEmail: 'u1@example.com',
      tier: 'pro',
    });

    expect(result).toBeNull();
    expect(mockEnsureGlobalSandboxSession).not.toHaveBeenCalled();
  });

  it('given a GLOBAL conversation with no session yet, auto-provisions one and resolves ITS driveId/ownerId — closes the credit-gate bypass (review finding P1, PR #2314)', async () => {
    // Before this fix, a session-less global conversation resolved null here
    // (the old "nothing to bill, run() will just deny" assumption), but
    // acquireSandbox's own auto-provisioning made run() actually SUCCEED —
    // so a credit-exhausted user's first message executed completely
    // unmetered. resolveBillingSession must see the SAME auto-provisioned
    // session acquireSandbox is about to act on, not a stale "no session".
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue({ type: 'global', userId: 'u1', isActive: true });
    const provisioned = makeSessionRecord({ id: 'auto-ses-1', driveId: null, ownerId: 'u1' });
    mockEnsureGlobalSandboxSession.mockResolvedValue({ ok: true, session: provisioned });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });

    const result = await deps.resolveBillingSession?.({
      userId: 'u1',
      tenantId: 'u1',
      conversationId: 'conv-fresh-global',
      actorEmail: 'u1@example.com',
      tier: 'pro',
    });

    expect(result).toEqual({ workspaceId: 'auto-ses-1', driveId: null, ownerId: 'u1' });
    expect(mockEnsureGlobalSandboxSession).toHaveBeenCalledWith('conv-fresh-global', expect.objectContaining({ userId: 'u1' }), undefined, {});
  });

  it('given a GLOBAL conversation whose auto-provisioning hits the session cap, fails CLOSED with { deny } rather than resolving null — a concurrent sibling\'s claim could still let acquireSandbox succeed moments later, executing unmetered (review finding — P1, PR #2314, second pass)', async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue({ type: 'global', userId: 'u1', isActive: true });
    mockEnsureGlobalSandboxSession.mockResolvedValue({ ok: false, reason: 'session_limit_reached' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });

    const result = await deps.resolveBillingSession?.({
      userId: 'u1',
      tenantId: 'u1',
      conversationId: 'conv-fresh-global',
      actorEmail: 'u1@example.com',
      tier: 'pro',
    });

    expect(result).toEqual({ deny: 'session_limit_reached', cause: 'session_limit_reached' });
  });

  it('given a GLOBAL conversation whose auto-provisioning fails with a transient spawn fault, ALSO fails CLOSED with { deny } — same reasoning as session_limit_reached: a retry (this call\'s own acquireSandbox, or a concurrent sibling) could still succeed after the transient fault clears (review finding — P1, PR #2314, third round)', async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue({ type: 'global', userId: 'u1', isActive: true });
    mockEnsureGlobalSandboxSession.mockResolvedValue({ ok: false, reason: 'spawn_failed' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });

    const result = await deps.resolveBillingSession?.({
      userId: 'u1',
      tenantId: 'u1',
      conversationId: 'conv-fresh-global',
      actorEmail: 'u1@example.com',
      tier: 'pro',
    });

    // `cause` keeps the underlying reason for the log; `deny` stays the coarse denial.
    expect(result).toEqual({ deny: 'provision_failed', cause: 'spawn_failed' });
  });

  it('given a GLOBAL conversation whose auto-provisioning attempt lost a claim with no winner found (attempted, reason no_session), STILL fails CLOSED — attempted-and-failed is never treated as safely null, regardless of which of the three reasons it is', async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue({ type: 'global', userId: 'u1', isActive: true });
    mockEnsureGlobalSandboxSession.mockResolvedValue({ ok: false, reason: 'no_session' });
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('u1', null) });

    const result = await deps.resolveBillingSession?.({
      userId: 'u1',
      tenantId: 'u1',
      conversationId: 'conv-fresh-global',
      actorEmail: 'u1@example.com',
      tier: 'pro',
    });

    expect(result).toEqual({ deny: 'provision_failed', cause: 'no_session' });
  });
});

describe('buildRealSandboxRunDeps({ actor, resolveSession }) — a caller that already holds the session (workspace exec)', () => {
  const now = new Date('2026-06-01T00:00:00Z');
  const heldSession: AgentSessionRecord = {
    id: 'ws-held',
    ownerId: 'held-owner',
    driveId: 'held-drive',
    name: null,
    envId: null,
    spriteKey: null,
    sandboxId: null,
    spriteInstanceId: null,
    egressPolicyToken: null,
    teardownRequestedAt: null,
    spriteTornDownAt: null,
    storageLastBilledAt: now,
    storageMeasuredBytes: null,
    storageMeasuredAt: null,
    lastActiveAt: null,
    endedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  const resolveSession = vi.fn(async () => ({ ok: true as const, session: heldSession }));

  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckSessionRuntimeGuardrail.mockReturnValue({ allowed: true });
    mockProvisionSessionSandbox.mockResolvedValue({ ok: true, sandboxId: 'sbx-held', resumed: true });
  });

  it('should BILL the injected session — an exec scope key resolves no conversation, and falling back to one would run unmetered', async () => {
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('caller', null), resolveSession });
    const result = await deps.resolveBillingSession?.({
      userId: 'caller',
      tenantId: 'held-owner',
      conversationId: 'workspace-exec:ws-held',
      actorEmail: 'caller@example.com',
      tier: 'pro',
    });
    expect(result).toEqual({ workspaceId: 'ws-held', driveId: 'held-drive', ownerId: 'held-owner' });
    expect(resolveSession).toHaveBeenCalledWith('workspace-exec:ws-held', expect.objectContaining({ userId: 'caller' }));
    expect(mockFindSessionForConversation).not.toHaveBeenCalled();
  });

  it('should ACQUIRE the injected session\'s sandbox through the shared guardrail + provision path', async () => {
    const deps = buildRealSandboxRunDeps({ actor: credentialActor('caller', null), resolveSession });
    const result = await deps.acquireSandbox({
      tenantId: 'held-owner',
      driveId: 'held-drive',
      userId: 'caller',
      conversationId: 'workspace-exec:ws-held',
      // The exec route names the workspace's own sandbox explicitly (leaf C: no fallback target).
      environment: ownSandboxTarget({ conversationId: 'workspace-exec:ws-held', driveId: 'held-drive' }),
    });
    expect(result).toMatchObject({ ok: true, sandboxId: 'sbx-held', workspaceId: 'ws-held' });
    expect(mockProvisionSessionSandbox).toHaveBeenCalledWith(heldSession, expect.objectContaining({ userId: 'caller' }));
    expect(mockCheckSessionRuntimeGuardrail).toHaveBeenCalledWith({ workspaceId: 'ws-held', now: expect.any(Number) });
    expect(mockFindSessionForConversation).not.toHaveBeenCalled();
  });
});

describe('buildSandboxTools', () => {
  it('should return exactly the four execution tools plus the discovery tool they take their id from', () => {
    expect(Object.keys(buildSandboxTools()).sort()).toEqual(['bash', 'editFile', 'list_environments', 'readFile', 'writeFile']);
  });
});

describe('productionResolveEnvironmentTarget — resolving the mandatory id (leaf C)', () => {
  const ctx = {
    userId: 'u1',
    tenantId: 'u1',
    driveId: 'd1',
    conversationId: 'a78aoz3je2ycbofz79zgez9q',
    actorEmail: 'u1@example.com',
    tier: 'pro' as const,
    // The dashboard assistant. A page conversation is a separate describe below.
    conversationKind: 'global' as const,
  };
  const ENV_ID = 'dw9jthqyaza6ga3b6m5nmpqw';

  beforeEach(() => {
    vi.clearAllMocks();
    mockCanRunCode.mockResolvedValue({ ok: true });
    mockIsLocalEnvsEnabled.mockReturnValue(true);
    mockFindEnvById.mockResolvedValue({ id: ENV_ID, name: 'mac', driveId: 'drive-1', substrate: 'local', visibleToGlobalAssistant: true });
    mockFindLocalByEnvId.mockResolvedValue({ envId: ENV_ID, ownerId: 'u1', label: 'jono-macstudio' });
    mockResolveDriveEnvPayer.mockResolvedValue({ payerId: 'drive-owner', tier: 'pro' });
  });

  it('revokes a bound environment on drive exclusion and on loss of local opt-in', async () => {
    const bound = { ...ctx, driveId: 'drive-1', boundEnvironmentId: ENV_ID };
    const resolve = () => productionResolveEnvironmentTarget({ ctx: bound, actor: U1, environmentId: bound.conversationId });
    expect(await resolve()).toMatchObject({ ok: true });
    mockExcludedDrives.mockResolvedValueOnce(new Set(['drive-1']));
    expect(await resolve()).toEqual({ ok: false, error: ENV_UNREACHABLE_MESSAGE, reachableEnvironments: [] });
    mockFindEnvById.mockResolvedValueOnce({ id: ENV_ID, driveId: 'drive-1', substrate: 'local', visibleToGlobalAssistant: false });
    expect(await resolve()).toEqual({ ok: false, error: ENV_UNREACHABLE_MESSAGE, reachableEnvironments: [] });
    expect(await resolve()).toMatchObject({ ok: true });
  });

  it("given the CONVERSATION's own id, should resolve its own sandbox without reading a single env row", async () => {
    const result = await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ctx.conversationId });
    expect(result).toEqual({
      ok: true,
      target: { id: ctx.conversationId, kind: 'conversation', label: expect.any(String), driveId: 'd1' },
      // The conversation's OWN payer, unchanged — never a second resolution.
      // Its own sandbox keeps the conversation's own drive on BOTH coordinates:
      // the drive-role leg applies there exactly as it always did.
      payer: { driveId: 'd1', ownerId: 'u1', tenantId: 'u1', tier: 'pro', gateDriveId: 'd1' },
    });
    expect(mockFindEnvById).not.toHaveBeenCalled();
    expect(mockResolveDriveEnvPayer).not.toHaveBeenCalled();
  });

  it('given a visible environment the caller OWNS, should resolve it, with the label read from the ROW and never from the input', async () => {
    const result = await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID });
    expect(result).toEqual({
      ok: true,
      target: { id: ENV_ID, kind: 'environment', label: 'jono-macstudio', driveId: 'drive-1', substrate: 'local' },
      // The PAYER is the ENVIRONMENT's drive owner, not the conversation's
      // driveless global coordinates (leaf D).
      payer: {
        driveId: 'drive-1',
        ownerId: 'drive-owner',
        tenantId: 'drive-owner',
        tier: 'pro',
        // A LOCAL env authorizes on machine ownership, so the drive-role leg
        // does not apply — `drive-1` stays the BILLING coordinate above.
        gateDriveId: undefined,
      },
    });
    expect(mockResolveDriveEnvPayer).toHaveBeenCalledWith('drive-1');
  });

  it('given the environment\'s drive has vanished, should refuse rather than bill the caller for a machine the drive was going to pay for', async () => {
    mockResolveDriveEnvPayer.mockResolvedValue(null);
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID })).toEqual({ ok: false, error: ENV_UNREACHABLE_MESSAGE });
  });

  it('given an id that does not exist, one owned by someone else, and one that is not visible, should refuse with the SAME sentence for all three', async () => {
    mockFindEnvById.mockResolvedValue(null);
    const missing = await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID });

    mockFindEnvById.mockResolvedValue({ id: ENV_ID, name: 'mac', driveId: 'drive-1', substrate: 'local', visibleToGlobalAssistant: true });
    mockFindLocalByEnvId.mockResolvedValue({ envId: ENV_ID, ownerId: 'someone-else', label: 'their-box' });
    const theirs = await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID });

    mockFindLocalByEnvId.mockResolvedValue({ envId: ENV_ID, ownerId: 'u1', label: 'jono-macstudio' });
    mockFindEnvById.mockResolvedValue({ id: ENV_ID, name: 'mac', driveId: 'drive-1', substrate: 'local', visibleToGlobalAssistant: false });
    const invisible = await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID });

    expect(missing).toEqual({ ok: false, error: ENV_UNREACHABLE_MESSAGE });
    expect(theirs).toEqual(missing);
    expect(invisible).toEqual(missing);
  });

  it('a SPRITE env keeps its drive as the gate drive; a LOCAL env does not — the exception is for hardware somebody owns', async () => {
    const local = await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID });
    expect(local).toMatchObject({ ok: true, payer: { driveId: 'drive-1', gateDriveId: undefined } });
    // A visible Sprite env cannot be reached today (no owner to check), so the
    // Sprite arm is asserted where it is decided rather than end to end.
    expect(mockFindEnvById).toHaveBeenCalledWith(ENV_ID);
  });

  it('given a SPRITE env, should RESOLVE on the drive permission — it has no owner, and needs none (scope correction 2026-09-12)', async () => {
    // This row previously asserted the opposite. The founder's ruling is exact
    // parity — "if the user can, their global assistant should be able to" — so
    // a cloud env's authority is `canRunCode` for its drive, and the absence of
    // an enrolling owner is not a refusal, it is the whole reason there is
    // nothing to opt in to.
    mockFindEnvById.mockResolvedValue({ id: ENV_ID, name: 'staging', driveId: 'drive-1', substrate: 'sprite', visibleToGlobalAssistant: false });
    mockFindLocalByEnvId.mockResolvedValue(null);
    mockCanRunCode.mockResolvedValue({ ok: true });
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID })).toMatchObject({
      ok: true,
      target: { kind: 'environment', substrate: 'sprite', label: 'staging' },
    });
    // And refused the moment the drive says no — the parity runs both ways.
    mockCanRunCode.mockResolvedValue({ ok: false, reason: 'insufficient_role' });
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID })).toEqual({ ok: false, error: ENV_UNREACHABLE_MESSAGE });
  });

  it('given the feature flag is off, should refuse a LOCAL environment with the same sentence — after reading it, because the substrate is what the flag is about', async () => {
    // This row previously asserted the flag refused BEFORE any read. That
    // short-circuit is exactly the defect: `LOCAL_ENVS_ENABLED` gates personal
    // hardware, so it cannot be answered without knowing the substrate, and
    // answering it early made every CLOUD env unreachable in production. The
    // lookup is required; the refusal is still the one message, so a caller
    // still learns nothing from it.
    mockIsLocalEnvsEnabled.mockReturnValue(false);
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID })).toEqual({ ok: false, error: ENV_UNREACHABLE_MESSAGE });
    expect(mockFindEnvById).toHaveBeenCalledWith(ENV_ID);
  });

  it('visibility is re-read on EVERY call, so switching it off refuses the next one rather than honouring an earlier reach', async () => {
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID })).toMatchObject({ ok: true });
    mockFindEnvById.mockResolvedValue({ id: ENV_ID, name: 'mac', driveId: 'drive-1', substrate: 'local', visibleToGlobalAssistant: false });
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID })).toEqual({ ok: false, error: ENV_UNREACHABLE_MESSAGE });
  });
});

describe('acquireSandbox — omission is never a default (leaf C)', () => {
  it('given NO resolved target, should refuse rather than fall back to the conversation\'s own sandbox', async () => {
    const deps = buildRealSandboxRunDeps({ actor: U1 });
    const result = await deps.acquireSandbox({ tenantId: 't1', userId: 'u1', conversationId: 'conv-1' });
    expect(result).toEqual({ ok: false, reason: 'provision_failed', cause: 'missing_environment' });
    expect(mockFindSessionForConversation).not.toHaveBeenCalled();
  });
});

describe('acquireSandbox — routing to a NAMED environment (leaf D)', () => {
  const ENV_ID = 'dw9jthqyaza6ga3b6m5nmpqw';
  const envTarget = { id: ENV_ID, kind: 'environment' as const, label: 'jono-macstudio', driveId: 'drive-1', substrate: 'local' as const };
  const envSession = {
    id: 'ws-env-1',
    ownerId: 'u1',
    driveId: null,
    envId: ENV_ID,
    name: null,
    sandboxId: null,
    spriteKey: null,
    spriteInstanceId: null,
    endedAt: null,
    createdAt: new Date('2026-09-12T00:00:00.000Z'),
  };
  const input = (over: Record<string, unknown> = {}) => ({
    tenantId: 'drive-owner',
    driveId: 'drive-1',
    userId: 'u1',
    conversationId: 'conv-1',
    environment: envTarget,
    ...over,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckSessionRuntimeGuardrail.mockReturnValue({ allowed: true });
    mockEnsureEnvironmentSession.mockResolvedValue({ ok: true, session: envSession });
    mockProvisionSessionSandbox.mockResolvedValue({ ok: true, sandboxId: 'local-env:' + ENV_ID, resumed: false });
  });

  it('should run in the ENVIRONMENT\'s own session — never this conversation\'s session re-pointed at it', async () => {
    const deps = buildRealSandboxRunDeps({ actor: U1 });
    const result = await deps.acquireSandbox(input());
    expect(mockEnsureEnvironmentSession).toHaveBeenCalledWith({ actor: U1, envId: ENV_ID, driveId: null });
    // The conversation's own session is never consulted on this path.
    expect(mockFindSessionForConversation).not.toHaveBeenCalled();
    expect(mockProvisionSessionSandbox).toHaveBeenCalledWith(envSession, U1);
    expect(result).toMatchObject({ ok: true, workspaceId: 'ws-env-1' });
  });

  it.each(['no_credits', 'org_wallet_paused'])('given an environment nobody can fund (%s), should keep the reason', async (detail) => {
    mockProvisionSessionSandbox.mockResolvedValue({ ok: false, reason: 'denied', denial: 'not_authorized', detail });
    expect(await buildRealSandboxRunDeps({ actor: U1 }).acquireSandbox(input())).toEqual({ ok: false, reason: detail });
  });

  it('given ONE conversation naming TWO environments across successive calls, should hold ONE SESSION PER ENVIRONMENT', async () => {
    const second = { ...envSession, id: 'ws-env-2', envId: 'j945few5ssv75k5ad0bowbb4' };
    mockEnsureEnvironmentSession.mockImplementation(async ({ envId }: { envId: string }) =>
      envId === ENV_ID ? { ok: true, session: envSession } : { ok: true, session: second },
    );
    const deps = buildRealSandboxRunDeps({ actor: U1 });
    const a = await deps.acquireSandbox(input());
    const b = await deps.acquireSandbox(input({ environment: { ...envTarget, id: second.envId } }));
    expect(a).toMatchObject({ workspaceId: 'ws-env-1' });
    expect(b).toMatchObject({ workspaceId: 'ws-env-2' });
    // Two environments, two sessions — nothing was re-pointed.
    expect(mockEnsureEnvironmentSession.mock.calls.map((call) => (call[0] as { envId: string }).envId)).toEqual([ENV_ID, second.envId]);
  });

  it('given a refused BIND, should keep the refusal\'s EXISTING typed word all the way to the agent — no new vocabulary', async () => {
    mockEnsureEnvironmentSession.mockResolvedValue({
      ok: false,
      reason: 'spawn_failed',
      refusal: { ok: false, reason: 'env_bind_refused', refusal: 'not_connected' },
    });
    const deps = buildRealSandboxRunDeps({ actor: U1 });
    expect(await deps.acquireSandbox(input())).toEqual({ ok: false, reason: 'local_not_connected' });
    expect(mockProvisionSessionSandbox).not.toHaveBeenCalled();
  });

  it('given a bind refused by the owner-only POLICY, should surface that refusal rather than a generic provisioning fault', async () => {
    mockEnsureEnvironmentSession.mockResolvedValue({
      ok: false,
      reason: 'spawn_failed',
      refusal: { ok: false, reason: 'env_bind_refused', refusal: 'bind_policy' },
    });
    const deps = buildRealSandboxRunDeps({ actor: U1 });
    expect(await deps.acquireSandbox(input())).toEqual({ ok: false, reason: 'local_bind_denied' });
  });

  it('given the owner is at their session cap, should deny with that reason as the cause', async () => {
    mockEnsureEnvironmentSession.mockResolvedValue({ ok: false, reason: 'session_limit_reached' });
    const deps = buildRealSandboxRunDeps({ actor: U1 });
    expect(await deps.acquireSandbox(input())).toEqual({ ok: false, reason: 'session_limit_reached', cause: 'session_limit_reached' });
  });

  it('given the runtime guardrail denies, should short-circuit BEFORE provisioning, keyed by the ENVIRONMENT session', async () => {
    mockCheckSessionRuntimeGuardrail.mockReturnValue({ allowed: false, reason: 'runtime_budget_exhausted' });
    const deps = buildRealSandboxRunDeps({ actor: U1 });
    expect(await deps.acquireSandbox(input())).toEqual({ ok: false, reason: 'runtime_budget_exhausted' });
    expect(mockCheckSessionRuntimeGuardrail).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws-env-1' }));
    expect(mockProvisionSessionSandbox).not.toHaveBeenCalled();
  });

  it("given a paused / revoked / policy-refusing environment at PROVISION, should keep the provisioner's typed reason", async () => {
    const deps = buildRealSandboxRunDeps({ actor: U1 });
    // `not_connected` keeps its own word (the requester fixes it in seconds);
    // `revoked` has no tool-level word and stays a provisioning fault with its
    // detail intact — the same mapping a sidebar-spawned env session gets.
    mockProvisionSessionSandbox.mockResolvedValue({ ok: false, reason: 'local_refused', refusal: 'not_connected' });
    expect(await deps.acquireSandbox(input())).toEqual({ ok: false, reason: 'local_not_connected' });
    mockProvisionSessionSandbox.mockResolvedValue({ ok: false, reason: 'local_refused', refusal: 'revoked', detail: 'revoked' });
    expect(await deps.acquireSandbox(input())).toEqual({ ok: false, reason: 'provision_failed', cause: 'revoked' });
  });
});

describe('resolveBillingSession — a named environment bills the ENVIRONMENT\'s drive (leaf D)', () => {
  const ENV_ID = 'dw9jthqyaza6ga3b6m5nmpqw';
  const envSession = { id: 'ws-env-1', ownerId: 'u1', driveId: null, envId: ENV_ID };

  beforeEach(() => {
    vi.clearAllMocks();
    mockEnsureEnvironmentSession.mockResolvedValue({ ok: true, session: envSession });
  });

  const ctx = {
    userId: 'u1',
    tenantId: 'u1',
    conversationId: 'conv-1',
    actorEmail: 'u1@example.com',
    tier: 'pro' as const,
    environment: { id: ENV_ID, kind: 'environment' as const, label: 'jono-macstudio', driveId: 'drive-1', substrate: 'local' as const },
  };

  it("resolves the payer from the ENVIRONMENT's drive, not the driveless conversation, through the SAME session acquire will use", async () => {
    const deps = buildRealSandboxRunDeps({ actor: U1 });
    expect(await deps.resolveBillingSession?.(ctx)).toEqual({ workspaceId: 'ws-env-1', driveId: 'drive-1', ownerId: 'u1' });
    expect(mockEnsureEnvironmentSession).toHaveBeenCalledWith({ actor: U1, envId: ENV_ID, driveId: null });
    // The conversation's own session is never resolved on this path — billing
    // and the run cannot see different sessions.
    expect(mockFindSessionForConversation).not.toHaveBeenCalled();
  });

  it('reports the first offline local bind through an addressed, metered bash call', async () => {
    mockEnsureEnvironmentSession.mockResolvedValue({
      ok: false, reason: 'spawn_failed', refusal: { ok: false, reason: 'env_bind_refused', refusal: 'not_connected' },
    });
    const deps = buildRealSandboxRunDeps({ actor: U1 });
    const acquireSandbox = vi.spyOn(deps, 'acquireSandbox');
    const logger = { error: vi.fn(), warn: vi.fn() };
    expect(deps.billing).toBeDefined();
    expect(await runBashInSandbox({
      command: 'pwd', ctx: { ...ctx, turnId: 'turn-local' }, deps: { ...deps, isEnabled: () => true, logger },
    })).toMatchObject({ success: false, reason: 'local_not_connected' });
    expect(mockEnsureEnvironmentSession).toHaveBeenCalledOnce();
    expect(acquireSandbox).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      reason: 'local_not_connected', turnId: 'turn-local', environmentId: ENV_ID,
    }));
  });

  it('fails CLOSED when the environment session cannot be resolved — never unmetered', async () => {
    mockEnsureEnvironmentSession.mockResolvedValue({ ok: false, reason: 'session_limit_reached' });
    const deps = buildRealSandboxRunDeps({ actor: U1 });
    expect(await deps.resolveBillingSession?.(ctx)).toEqual({ deny: 'session_limit_reached', cause: 'session_limit_reached' });
    mockEnsureEnvironmentSession.mockResolvedValue({ ok: false, reason: 'spawn_failed' });
    // The environment path carries the underlying reason as `cause` too, so the denial log says why.
    expect(await deps.resolveBillingSession?.(ctx)).toEqual({ deny: 'provision_failed', cause: 'spawn_failed' });
  });
});

describe('a mis-addressed call lands where the owner\'s click still gates it (leaf D)', () => {
  const ENV_ID = 'dw9jthqyaza6ga3b6m5nmpqw';

  it("reconnecting to a routed environment goes through the LOCAL host with the ACTING principal — so the grant, and therefore the owner's passkey-verified click, is on the unchanged path", async () => {
    const attached: Array<{ sandboxId: string }> = [];
    const principals: unknown[] = [];
    mockResolveSandboxHostForSandboxId.mockImplementation(async (_sandboxId: string, principal: unknown) => {
      principals.push(principal);
      return {
        attach: async (args: { sandboxId: string }) => {
          attached.push(args);
          return null;
        },
      };
    });

    const deps = buildRealSandboxRunDeps({ actor: U1 });
    // The address an environment-routed acquire returns is derived, not stored
    // (invariant 9), and the registry's PARSE — not a database read — is what
    // decides which substrate answers.
    await deps.reconnect(`local-env:${ENV_ID}`, { userId: 'u1', workspaceId: 'ws-env-1', conversationId: 'conv-1' });

    expect(attached).toEqual([{ sandboxId: `local-env:${ENV_ID}` }]);
    // The principal is the ACTING user, which is what is signed into the grant
    // and what the owner's local prompt names. Routing changed where a call
    // goes; it changed nothing about who it claims to be.
    expect(principals).toEqual([{ userId: 'u1', sessionId: 'ws-env-1', conversationId: 'conv-1' }]);
  });
});

describe('only the GLOBAL assistant reaches a persistent environment (Codex P1, #2616)', () => {
  const ENV_ID = 'dw9jthqyaza6ga3b6m5nmpqw';
  const pageCtx = {
    userId: 'u1',
    tenantId: 'u1',
    driveId: 'd1',
    conversationId: 'a78aoz3je2ycbofz79zgez9q',
    actorEmail: 'u1@example.com',
    tier: 'pro' as const,
    conversationKind: 'page' as const,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockCanRunCode.mockResolvedValue({ ok: true });
    mockIsLocalEnvsEnabled.mockReturnValue(true);
    mockFindEnvById.mockResolvedValue({ id: ENV_ID, name: 'mac', driveId: 'drive-1', substrate: 'local', visibleToGlobalAssistant: true });
    mockFindLocalByEnvId.mockResolvedValue({ envId: ENV_ID, ownerId: 'u1', label: 'jono-macstudio' });
    mockResolveDriveEnvPayer.mockResolvedValue({ payerId: 'drive-owner', tier: 'pro' });
  });

  it('a PAGE conversation gets the own-sandbox row and NOTHING else — it never learns a machine exists', async () => {
    expect(await productionListReachableEnvironments(pageCtx, U1)).toEqual([]);
    // And it does not even reach the flag or the store to find that out.
    expect(mockIsLocalEnvsEnabled).not.toHaveBeenCalled();
    expect(mockFindEnvById).not.toHaveBeenCalled();
  });

  it("a PAGE conversation naming a REAL visible env the actor owns is refused with the SAME sentence as an unreachable one", async () => {
    const refused = await productionResolveEnvironmentTarget({ actor: U1, ctx: pageCtx, environmentId: ENV_ID });
    expect(refused).toEqual({ ok: false, error: ENV_UNREACHABLE_MESSAGE });
    // Refused BEFORE the lookup, so it cannot probe for an id's existence.
    expect(mockFindEnvById).not.toHaveBeenCalled();

    // The very same id, from the dashboard assistant, resolves — so the refusal
    // above is the conversation kind answering and not a broken fixture.
    const globalCtx = { ...pageCtx, conversationKind: 'global' as const };
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx: globalCtx, environmentId: ENV_ID })).toMatchObject({ ok: true });
  });

  it("a PAGE conversation still reaches its OWN sandbox — this narrows persistent environments, not code execution", async () => {
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx: pageCtx, environmentId: pageCtx.conversationId })).toMatchObject({
      ok: true,
      target: { kind: 'conversation' },
    });
  });

  it('an actor context with NO conversation kind fails CLOSED, as a page conversation', async () => {
    const unknown = { ...pageCtx, conversationKind: undefined };
    expect(await productionListReachableEnvironments(unknown, U1)).toEqual([]);
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx: unknown, environmentId: ENV_ID })).toEqual({ ok: false, error: ENV_UNREACHABLE_MESSAGE });
  });
});

describe('createResolveSandboxActorContext — the conversation kind rides the actor context', () => {
  it("keeps a request's global chat source distinct from persisted assistant authority", async () => {
    const resolve = createResolveSandboxActorContext(makeDeps());
    const global = await resolve({ userId: 'u1', accessActor: U1, conversationId: 'conv-1', chatSource: { type: 'global' } });
    expect('error' in global ? null : global.conversationKind).toBe('page');

    const page = await resolve({
      userId: 'u1',
      accessActor: U1,
      conversationId: 'conv-1',
      chatSource: { type: 'page', agentPageId: 'page-agent-1' },
      locationContext: { currentDrive: { id: 'd1', name: 'D', slug: 'd' } },
    });
    expect('error' in page ? null : page.conversationKind).toBe('page');

    // No chatSource at all: page, because it has not established otherwise.
    const unknown = await resolve({
      userId: 'u1',
      accessActor: U1,
      conversationId: 'conv-1',
      locationContext: { currentDrive: { id: 'd1', name: 'D', slug: 'd' } },
    });
    expect('error' in unknown ? null : unknown.conversationKind).toBe('page');
  });
});

describe('a CLOUD (Sprite) env reaches by canRunCode parity (founder ruling 2026-09-12)', () => {
  const ENV_ID = 'j945few5ssv75k5ad0bowbb4';
  const ctx = {
    userId: 'u1',
    tenantId: 'u1',
    conversationId: 'a78aoz3je2ycbofz79zgez9q',
    actorEmail: 'u1@example.com',
    tier: 'pro' as const,
    conversationKind: 'global' as const,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockCanRunCode.mockResolvedValue({ ok: true });
    mockIsLocalEnvsEnabled.mockReturnValue(true);
    mockCanRunCode.mockResolvedValue({ ok: true });
    mockResolveDriveEnvPayer.mockResolvedValue({ payerId: 'drive-owner', tier: 'pro' });
    mockFindEnvById.mockResolvedValue({ id: ENV_ID, name: 'staging', driveId: 'drive-1', substrate: 'sprite', visibleToGlobalAssistant: false });
    mockFindLocalByEnvId.mockResolvedValue(null);
  });

  it('given a drive where the user has edit access, should resolve the cloud env WITHOUT any visibility toggle', async () => {
    const result = await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID });
    expect(result).toMatchObject({ ok: true, target: { id: ENV_ID, kind: 'environment', substrate: 'sprite', driveId: 'drive-1' } });
    // The authority is canRunCode for the ENV's drive — asked verbatim.
    expect(mockCanRunCode).toHaveBeenCalledWith(expect.objectContaining({ actor: U1, driveId: 'drive-1' }));
    // A Sprite env has no sibling to read, and none is read.
    expect(mockFindLocalByEnvId).not.toHaveBeenCalled();
  });

  it('given a VIEWER (canRunCode denies insufficient_role), should refuse with the ONE message — exactly as in-drive', async () => {
    mockCanRunCode.mockResolvedValue({ ok: false, reason: 'insufficient_role' });
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID })).toEqual({ ok: false, error: ENV_UNREACHABLE_MESSAGE });
  });

  it('given a drive the user is NOT in, a REAL id gets the identical refusal to a guess', async () => {
    mockCanRunCode.mockResolvedValue({ ok: false, reason: 'no_drive_access' });
    const realButForbidden = await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID });
    mockFindEnvById.mockResolvedValue(null);
    const guessed = await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: 'dw9jthqyaza6ga3b6m5nmpqw' });
    expect(realButForbidden).toEqual({ ok: false, error: ENV_UNREACHABLE_MESSAGE });
    expect(guessed).toEqual(realButForbidden);
  });

  it('given the kill switch off or an ineligible PAYER tier, should refuse — the drive\'s payer governs, not the user\'s own tier', async () => {
    for (const reason of ['kill_switch_off', 'tier_ineligible'] as const) {
      mockCanRunCode.mockResolvedValue({ ok: false, reason });
      expect(await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID }), reason).toEqual({ ok: false, error: ENV_UNREACHABLE_MESSAGE });
    }
  });

  it('re-checks canRunCode on EVERY call — losing edit access mid-conversation refuses the next one', async () => {
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID })).toMatchObject({ ok: true });
    mockCanRunCode.mockResolvedValue({ ok: false, reason: 'insufficient_role' });
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID })).toEqual({ ok: false, error: ENV_UNREACHABLE_MESSAGE });
    expect(mockCanRunCode).toHaveBeenCalledTimes(2);
  });

  it('given a PAGE conversation, a cloud env id is still refused before canRunCode is even asked', async () => {
    const page = { ...ctx, conversationKind: 'page' as const };
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx: page, environmentId: ENV_ID })).toEqual({ ok: false, error: ENV_UNREACHABLE_MESSAGE });
    expect(mockCanRunCode).not.toHaveBeenCalled();
    expect(mockFindEnvById).not.toHaveBeenCalled();
  });

  it("the cloud target keeps the drive on BOTH coordinates — the drive is its authority, so the gate asks about it too", async () => {
    const result = await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: ENV_ID });
    expect(result).toMatchObject({ ok: true, payer: { driveId: 'drive-1', gateDriveId: 'drive-1', ownerId: 'drive-owner' } });
  });
});

describe('the cloud SESSION is bound to the ENV\'s drive (scope correction, point 3)', () => {
  const ENV_ID = 'j945few5ssv75k5ad0bowbb4';
  const cloudTarget = { id: ENV_ID, kind: 'environment' as const, label: 'staging', driveId: 'drive-1', substrate: 'sprite' as const };
  const localTarget = { id: 'dw9jthqyaza6ga3b6m5nmpqw', kind: 'environment' as const, label: 'jono-macstudio', driveId: 'drive-9', substrate: 'local' as const };

  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckSessionRuntimeGuardrail.mockReturnValue({ allowed: true });
    mockEnsureEnvironmentSession.mockResolvedValue({ ok: true, session: { id: 'ws-1', ownerId: 'u1', driveId: 'drive-1', envId: ENV_ID } });
    mockProvisionSessionSandbox.mockResolvedValue({ ok: true, sandboxId: 'sbx', resumed: false });
  });

  it("a CLOUD env's session carries the env's drive — the drive agreement is satisfied, not bypassed", async () => {
    const deps = buildRealSandboxRunDeps({ actor: U1 });
    await deps.acquireSandbox({ tenantId: 'drive-owner', driveId: 'drive-1', userId: 'u1', conversationId: 'conv-1', environment: cloudTarget });
    expect(mockEnsureEnvironmentSession).toHaveBeenCalledWith({ actor: U1, envId: ENV_ID, driveId: 'drive-1' });
  });

  it('a LOCAL machine keeps its DRIVELESS session — only that substrate is the exception', async () => {
    const deps = buildRealSandboxRunDeps({ actor: U1 });
    await deps.acquireSandbox({ tenantId: 'u1', userId: 'u1', conversationId: 'conv-1', environment: localTarget });
    expect(mockEnsureEnvironmentSession).toHaveBeenCalledWith({ actor: U1, envId: localTarget.id, driveId: null });
  });

  it("billing for a cloud env keys on the ENV's drive and the session bound to it", async () => {
    const deps = buildRealSandboxRunDeps({ actor: U1 });
    const billing = await deps.resolveBillingSession?.({
      userId: 'u1',
      tenantId: 'drive-owner',
      conversationId: 'conv-1',
      actorEmail: 'u1@example.com',
      tier: 'pro',
      environment: cloudTarget,
    });
    expect(billing).toEqual({ workspaceId: 'ws-1', driveId: 'drive-1', ownerId: 'u1' });
    expect(mockEnsureEnvironmentSession).toHaveBeenCalledWith({ actor: U1, envId: ENV_ID, driveId: 'drive-1' });
  });
});

describe('LOCAL_ENVS_ENABLED gates local machines only, at RESOLUTION too', () => {
  const CLOUD_ID = 'j945few5ssv75k5ad0bowbb4';
  const LOCAL_ID = 'dw9jthqyaza6ga3b6m5nmpqw';
  const ctx = {
    userId: 'u1',
    tenantId: 'u1',
    conversationId: 'a78aoz3je2ycbofz79zgez9q',
    actorEmail: 'u1@example.com',
    tier: 'pro' as const,
    conversationKind: 'global' as const,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockCanRunCode.mockResolvedValue({ ok: true });
    mockResolveDriveEnvPayer.mockResolvedValue({ payerId: 'drive-owner', tier: 'pro' });
  });

  it('refuses an omitted cloud target when the persisted workspace drive differs from the environment drive', async () => {
    mockFindEnvById.mockResolvedValue({ id: CLOUD_ID, name: 'cloud', driveId: 'drive-1', substrate: 'sprite' });
    const bound = { ...ctx, driveId: 'different-drive', boundEnvironmentId: CLOUD_ID };
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx: bound, environmentId: bound.conversationId })).toEqual({
      ok: false, error: ENV_UNREACHABLE_MESSAGE, reachableEnvironments: [],
    });
  });

  it('given the flag OFF, a CLOUD env id should still RESOLVE — the flag is about personal hardware', async () => {
    mockIsLocalEnvsEnabled.mockReturnValue(false);
    mockFindEnvById.mockResolvedValue({ id: CLOUD_ID, name: 'staging', driveId: 'drive-1', substrate: 'sprite', visibleToGlobalAssistant: false });
    mockFindLocalByEnvId.mockResolvedValue(null);
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: CLOUD_ID })).toMatchObject({
      ok: true,
      target: { kind: 'environment', substrate: 'sprite' },
    });
  });

  it('given the flag OFF, a LOCAL env id should still be REFUSED — that opt-in is exactly what the flag is for', async () => {
    mockIsLocalEnvsEnabled.mockReturnValue(false);
    mockFindEnvById.mockResolvedValue({ id: LOCAL_ID, name: 'mac', driveId: 'drive-1', substrate: 'local', visibleToGlobalAssistant: true });
    mockFindLocalByEnvId.mockResolvedValue({ envId: LOCAL_ID, ownerId: 'u1', label: 'jono-macstudio' });
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: LOCAL_ID })).toEqual({ ok: false, error: ENV_UNREACHABLE_MESSAGE });
  });

  it('given the flag ON, the same LOCAL env resolves — so the row above is the flag answering, not a broken fixture', async () => {
    mockIsLocalEnvsEnabled.mockReturnValue(true);
    mockFindEnvById.mockResolvedValue({ id: LOCAL_ID, name: 'mac', driveId: 'drive-1', substrate: 'local', visibleToGlobalAssistant: true });
    mockFindLocalByEnvId.mockResolvedValue({ envId: LOCAL_ID, ownerId: 'u1', label: 'jono-macstudio' });
    expect(await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: LOCAL_ID })).toMatchObject({ ok: true, target: { substrate: 'local' } });
  });

  it('discovery asks canRunCode with the SAME origin resolution does — no laxer list than the next call honours', async () => {
    const agentCtx = { ...ctx, requestOrigin: 'agent' as const, agentPageId: 'page-1' };
    mockListGlobalAssistantEnvironments.mockResolvedValue([]);
    await productionListReachableEnvironments(agentCtx, U1);
    expect(mockListGlobalAssistantEnvironments).toHaveBeenCalledWith(U1, { requestOrigin: 'agent', agentPageId: 'page-1' });
  });
});

describe("a free payer's Home env", () => {
  const free = { findUser: async () => ({ subscriptionTier: 'free' }), findDrive: async () => ({ ownerId: 'u1', orgId: null }) };
  const boundTo = (envId: string) => createResolveSandboxActorContext(makeDeps({
    ...free,
    findSessionForConversation: async () => ({ driveId: 'home-drive', ownerId: 'u1', envId }),
    isHomeEnv: async (ref) => ref.envId === 'env-home' && ref.driveId === 'home-drive',
  }))(baseGlobalContext);

  afterEach(() => vi.unstubAllEnvs());
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', 'true');
    mockCanRunCode.mockResolvedValue({ ok: true });
    mockExcludedDrives.mockResolvedValue(new Set());
  });

  it('is named on the context of a session bound to it, and of no other session', async () => {
    expect(await boundTo('env-home')).toMatchObject({ tier: 'free', homeEnvId: 'env-home' });
    expect(await boundTo('env-other')).not.toHaveProperty('homeEnvId');
  });

  const ctx = {
    userId: 'u1', tenantId: 'u1', driveId: 'home-drive', conversationId: 'a78aoz3je2ycbofz79zgez9q',
    actorEmail: 'u1@example.com', tier: 'free' as const, conversationKind: 'global' as const, homeEnvId: 'env-home',
  };

  it('is not carried over to another env the conversation addresses', async () => {
    mockFindEnvById.mockResolvedValue({ id: 'env-other', name: 'staging', driveId: 'home-drive', substrate: 'sprite', isHome: false });
    mockResolveDriveEnvPayer.mockResolvedValue({ payerId: 'u1', tier: 'free' });
    const other = await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: 'env-other' });
    expect(other).toMatchObject({ ok: true, payer: { homeEnvId: undefined } });
  });

  it('is named when the env addressed is Home', async () => {
    mockFindEnvById.mockResolvedValue({ id: 'env-home', name: 'Home', driveId: 'home-drive', substrate: 'sprite', isHome: true });
    mockResolveDriveEnvPayer.mockResolvedValue({ payerId: 'u1', tier: 'free' });
    const home = await productionResolveEnvironmentTarget({ actor: U1, ctx, environmentId: 'env-home' });
    expect(home).toMatchObject({ ok: true, payer: { homeEnvId: 'env-home', gateDriveId: 'home-drive' } });
  });

  it('is opened for a first call only while the operator switch is on', async () => {
    const { homeEnvId: _bound, ...unbound } = { ...ctx, driveId: undefined, hasSession: false };
    mockEnsureHomeEnvForOwner.mockResolvedValue({ ok: true, envId: 'env-home', homeDriveId: 'home-drive' });
    const first = () => productionResolveEnvironmentTarget({ actor: U1, ctx: unbound, environmentId: ctx.conversationId });
    expect(await first()).toMatchObject({ ok: true, payer: { homeEnvId: 'env-home' } });

    mockEnsureHomeEnvForOwner.mockClear();
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', undefined);
    expect(await first()).toMatchObject({ ok: true, payer: { homeEnvId: undefined, driveId: undefined } });
    expect(mockEnsureHomeEnvForOwner).not.toHaveBeenCalled();
  });
});
