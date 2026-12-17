import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '../route';
import type { SessionAuthResult } from '@/lib/auth';

// ============================================================================
// Route-level regression test for GitHub-integration/sandbox-tool suppression
// in 'search' tool-exposure mode.
//
// The bug this guards against: `resolvePageAgentIntegrationTools` needs the
// PRE-exposure tool set to detect whether the sandbox git/gh CLI toolkit is
// active (search mode moves non-core tools, including all sandbox tools,
// behind execute_tool — hiding their names from a top-level key scan). A
// prior implementation captured the tool set AFTER `applyToolExposureMode`
// ran, so suppression silently never fired in search mode. `resolveThe
// PageAgentIntegrationTools` is mocked here (its own suppression logic is
// covered by integration-tool-resolver.test.ts) — this test only asserts on
// what the ROUTE passes as `currentTools`, which is the part a resolver-level
// unit test cannot observe.
// ============================================================================

vi.mock('@/lib/ai/core/model-key-source', () => ({ resolveModelKeySource: vi.fn(async () => ({ source: 'managed' })), markManagedConversation: vi.fn(async () => undefined) }));
vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn((result: unknown) => result != null && typeof result === 'object' && 'error' in result),
  authSessionIdOf: vi.fn(() => null),
  isMCPAuthResult: vi.fn(() => false),
  checkMCPPageScope: vi.fn().mockResolvedValue(null),
  getAllowedDriveIds: vi.fn(() => []),
  isScopedMCPAuth: vi.fn(() => false),
  // Same boolean as isScopedMCPAuth for these fixtures; the real helper reads
  // through getAllowedDriveIds so it also covers dispatched service auth.
  //
  // Typed from the REAL exports, so a signature change here fails typecheck
  // rather than leaving a silently stale stub. The bodies reimplement rather
  // than delegate to the sibling `getAllowedDriveIds` mock: that mock is a
  // fixed `() => []` in these fixtures, so delegating would make every
  // credential read as unscoped and the scope assertions vacuous.
  isDriveScopedPrincipal: vi.fn<typeof import('@/lib/auth').isDriveScopedPrincipal>(
    (auth) => (('allowedDriveIds' in auth ? auth.allowedDriveIds : []) ?? []).length > 0,
  ),
  isServiceAuthResult: vi.fn<typeof import('@/lib/auth').isServiceAuthResult>(
    (result): result is import('@/lib/auth').ServiceAuthResult =>
      !('error' in result) && 'tokenType' in result && result.tokenType === 'service',
  ),
  canPrincipalViewPage: vi.fn().mockResolvedValue(true),
  canPrincipalEditPage: vi.fn().mockResolvedValue(true),
}));

vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
  canUserViewPage: vi.fn().mockResolvedValue(true),
  canUserEditPage: vi.fn().mockResolvedValue(true),
}));
vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({
  getActorInfo: vi.fn().mockResolvedValue({ actorEmail: 'test@test.com', actorDisplayName: 'Test' }),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => {
  // Declared INSIDE the factory: `vi.mock` is hoisted above every top-level
  // binding, so a shared helper declared outside is still uninitialized here.
  const stub = () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    child: vi.fn(() => ({
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn(),
    })),
  });
  // `api` as well as `ai`: the conversation repository and the lifecycle
  // emitter log there, and both are now reached — `createConversation` used to
  // bail before either. A missing channel surfaces as an unhandled rejection
  // inside a fire-and-forget block, which passes the suite and fails the run.
  return {
    loggers: { ai: stub(), api: stub(), db: stub() },
    logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
  };
});
vi.mock('@pagespace/lib/audit/audit-log', () => ({
  auditRequest: vi.fn(),
}));

vi.mock('@pagespace/db/db', () => {
  const pageRow = {
    id: 'page_123',
    title: 'Test Page',
    systemPrompt: null,
    enabledTools: null,
    toolExposureMode: 'search',
    aiProvider: 'openai',
    aiModel: 'openai/gpt-5.4-nano',
    driveId: 'drive_A',
    includeDrivePrompt: false,
    includePageTree: false,
    pageTreeScope: null,
    // This suite is ABOUT the sandbox git toolkit reaching the integration
    // resolver — the per-agent switch must be on for the tools to exist at all.
    sandboxEnabled: true,
    revision: 0,
  };
  const dbLike = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => {
          const result = Promise.resolve([pageRow]);
          return Object.assign(result, {
            orderBy: vi.fn().mockResolvedValue([]),
            limit: vi.fn().mockResolvedValue([]),
            // The route's atomic active-conversation re-check
            // (`.where(...).for('update').limit(1)`) — active by default,
            // this suite isn't about that race.
            for: vi.fn(() => ({ limit: vi.fn().mockResolvedValue([{ isActive: true }]) })),
          });
        }),
      })),
    })),
  };
  return {
    db: {
      ...dbLike,
      // `createConversation` reaches this now. It used to short-circuit before
      // the insert because the owner-conflict probe read THIS page fixture as a
      // conflicting message row (it selected `userId`, the page row has none,
      // and `undefined !== null` passed the JS filter). That probe is a scoped
      // existence check in SQL now, so it correctly finds nothing and the
      // creation proceeds — which is the path that needs an insert.
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          onConflictDoNothing: vi.fn(() => ({
            returning: vi.fn().mockResolvedValue([{ id: 'conv_new', rev: 1 }]),
          })),
          returning: vi.fn().mockResolvedValue([{ id: 'conv_new', rev: 1 }]),
        })),
      })),
      // A transaction runs its callback against the same db-like shape.
      transaction: vi.fn(async (callback: (tx: typeof dbLike) => Promise<unknown>) => callback(dbLike)),
    },
  };
});
// exists/sql: globalConversationRepository's module-scope `hasMessages` query
// (now reachable transitively via stream-takeover -> materialize-interrupted-stream
// -> global-conversation-repository, #2153) needs both or the module throws on import.
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
  and: vi.fn(),
  exists: vi.fn(),
  sql: vi.fn(),
  // The rest of the operator surface the repositories reach for. A partial
  // mock here does not fail loudly: the missing export is `undefined`, so the
  // first call throws mid-turn and the assertion below just sees zero calls.
  ne: vi.fn(),
  isNull: vi.fn(),
  isNotNull: vi.fn(),
  inArray: vi.fn(),
  isDistinctFrom: vi.fn(),
}));
vi.mock('@pagespace/db/schema/auth', () => ({
  users: { id: 'id' },
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id' },
  drives: { id: 'id', drivePrompt: 'drivePrompt' },
}));

vi.mock('@/lib/subscription/rate-limit-middleware', () => ({
  requiresProSubscription: vi.fn().mockReturnValue(false),
  createSubscriptionRequiredResponse: vi.fn(),
  createAdminRestrictedResponse: vi.fn(),
}));

vi.mock('@pagespace/lib/billing/credit-gate', () => ({
  canConsumeAI: vi.fn().mockResolvedValue({ allowed: true, reason: 'unlimited' }),
}));

vi.mock('@/lib/websocket', () => ({
  broadcastCreditsEvent: vi.fn(),
  broadcastAiStreamStart: vi.fn().mockResolvedValue(undefined),
  broadcastAiStreamComplete: vi.fn().mockResolvedValue(undefined),
  broadcastChatUserMessage: vi.fn(),
}));

vi.mock('@/lib/ai/core/provider-factory', () => ({
  createAIProvider: vi.fn().mockResolvedValue({ model: {} }),
  updateUserProviderSettings: vi.fn(),
  createProviderErrorResponse: vi.fn(),
  isProviderError: vi.fn().mockReturnValue(false),
}));
// git_clone stands in for the sandbox git/gh CLI toolkit — a real sandbox
// toolkit registers ~56 tool names, but only one is needed to prove
// suppression sees it. list_pages is a non-sandbox, non-core tool so it gets
// deferred behind execute_tool in search mode alongside git_clone.
vi.mock('@/lib/ai/core/ai-tools', () => ({
  pageSpaceTools: {
    git_clone: { description: 'git_clone' },
    list_pages: { description: 'list_pages' },
  },
}));
vi.mock('@/lib/repositories/message-repository', () => ({
  messageRepository: {
    savePageMessage: vi.fn().mockResolvedValue({ saved: true, rev: 1 }),
    saveGlobalMessage: vi.fn().mockResolvedValue({ saved: true, rev: 1 }),
    insertPageStreamingPlaceholder: vi.fn().mockResolvedValue({ inserted: true }),
    insertGlobalStreamingPlaceholder: vi.fn().mockResolvedValue({ inserted: true }),
  },
}));

vi.mock('@/lib/ai/core/message-utils', () => ({
  extractMessageContent: vi.fn().mockReturnValue('test content'),
  extractToolCalls: vi.fn().mockReturnValue([]),
  extractToolResults: vi.fn().mockReturnValue([]),
  sanitizeMessagesForModel: vi.fn().mockReturnValue([]),
  convertDbMessageToUIMessage: vi.fn(),
}));
vi.mock('@/lib/ai/core/mention-processor', () => ({
  processMentionsInMessage: vi.fn().mockReturnValue({ mentions: [], pageIds: [] }),
}));
vi.mock('@/lib/ai/core/timestamp-utils', () => ({
  buildTimestampSystemPrompt: vi.fn().mockReturnValue(''),
}));
vi.mock('@/lib/ai/core/system-prompt', () => ({
  buildSystemPrompt: vi.fn().mockReturnValue(''),
  buildPersonalizationPrompt: vi.fn().mockReturnValue(''),
  TOOL_DISCOVERY_PROMPT: 'discover tools',
  buildNonCoreToolNamesPrompt: vi.fn().mockReturnValue(''),
}));
// Not a built-in Imago agent: the route's Imago context load fails the turn
// closed if it throws, so it must not reach this file's partial db mock.
vi.mock('@/lib/ai/core/imago-agent-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/core/imago-agent-context')>()),
  loadImagoAgentContext: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/ai/core/page-tree-context', () => ({
  getPageTreeContext: vi.fn(),
}));
vi.mock('@/lib/ai/core/mcp-tool-converter', () => ({
  convertMCPToolsToAISDKSchemas: vi.fn(),
  parseMCPToolName: vi.fn(),
  sanitizeToolNamesForProvider: vi.fn(),
}));
vi.mock('@/lib/ai/core/personalization-utils', () => ({
  getUserPersonalization: vi.fn().mockResolvedValue(null),
}));
// Real exports underneath the stubs: the route builds execute_tool with the
// SDK's `jsonSchema()` during tool exposure, before the resolver under test
// runs, so an export missing here fails the route ahead of the assertion.
vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ai')>()),
  streamText: vi.fn(),
  convertToModelMessages: vi.fn().mockReturnValue([]),
  stepCountIs: vi.fn(),
  hasToolCall: vi.fn(() => () => false),
  tool: vi.fn((config) => config),
  createUIMessageStream: vi.fn(),
  createUIMessageStreamResponse: vi.fn(),
}));

vi.mock('@paralleldrive/cuid2', () => ({
  createId: vi.fn().mockReturnValue('generated_id'),
  init: vi.fn(() => vi.fn(() => 'test-cuid')),
}));

vi.mock('@/lib/logging/mask', () => ({
  maskIdentifier: vi.fn((id: string) => `***${id.slice(-3)}`),
}));

vi.mock('@pagespace/lib/monitoring/activity-tracker', () => ({
  trackFeature: vi.fn(),
}));

vi.mock('@pagespace/lib/monitoring/ai-monitoring', () => ({
  AIMonitoring: {
    trackUsage: vi.fn(),
    trackToolUsage: vi.fn(),
  },
  extractOpenRouterCostDollars: vi.fn(() => undefined),
  extractOpenRouterGenerationIds: vi.fn(() => []),
}));

vi.mock('@/lib/mcp', () => ({
  getMCPBridge: vi.fn(),
}));

vi.mock('@/services/api/page-mutation-service', () => ({
  applyPageMutation: vi.fn(),
  PageRevisionMismatchError: class extends Error {},
}));

vi.mock('@/lib/ai/core/stream-abort-registry', () => ({
  createStreamAbortController: vi.fn().mockReturnValue({ streamId: 'stream_123', signal: new AbortController().signal }),
  removeStream: vi.fn(),
  STREAM_ID_HEADER: 'x-stream-id',
}));

vi.mock('@/lib/ai/core/validate-image-parts', () => ({
  validateUserMessageFileParts: vi.fn().mockReturnValue({ valid: true }),
  hasFileParts: vi.fn().mockReturnValue(false),
}));

vi.mock('@/lib/ai/core/model-capabilities', () => ({
  getModelCapabilities: vi.fn(),
  hasVisionCapability: vi.fn().mockReturnValue(true),
  hasPdfInputCapability: vi.fn().mockReturnValue(false),
  getToolMediaCapabilities: vi.fn().mockReturnValue({ hasVision: true, hasPdfInput: false, hasToolResultMedia: true }),
}));

// This suite is about GitHub-suppression given the sandbox toolkit IS
// present — a real DB-backed payer-tier lookup is out of scope here (and
// the `db` mock above has no `.query` shape for it), so the payer is always
// eligible.
vi.mock('@/lib/ai/core/sandbox-tool-eligibility', () => ({
  resolveSandboxToolEligibility: vi.fn().mockResolvedValue(true),
  resolveSandboxToolEligibilityForConversation: vi.fn().mockResolvedValue(true),
}));

// The resolver itself (and its suppression logic) is unit-tested in
// integration-tool-resolver.test.ts. This test only needs to observe what
// the route passes as `currentTools`.
vi.mock('@/lib/ai/core/integration-tool-resolver', () => ({
  resolvePageAgentIntegrationTools: vi.fn().mockResolvedValue({}),
}));

import { authenticateRequestWithOptions } from '@/lib/auth';
import { resolvePageAgentIntegrationTools } from '@/lib/ai/core/integration-tool-resolver';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const mockUserId = 'user_123';
const chatId = 'page_123'; // in drive_A per db mock above

const mockWebAuth = (userId: string): SessionAuthResult => ({
  userId,
  tokenVersion: 0,
  tokenType: 'session',
  sessionId: 'test-session-id',
  role: 'user',
  adminRoleVersion: 0,
});

const createChatRequest = () => {
  return new Request('https://example.com/api/ai/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': '200', 'X-Browser-Session-Id': 'session-1' },
    body: JSON.stringify({
      messages: [
        { id: 'msg_1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] },
      ],
      chatId,
      selectedProvider: 'openai',
      selectedModel: 'openai/gpt-5.4-nano',
    }),
  });
};

describe('POST /api/ai/chat - GitHub suppression sees sandbox tools in search mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes the pre-exposure tool set (including sandbox tools) to resolvePageAgentIntegrationTools even in search mode', async () => {
    const auth = mockWebAuth(mockUserId);
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(auth);

    await POST(createChatRequest());

    expect(resolvePageAgentIntegrationTools).toHaveBeenCalledTimes(1);
    const call = vi.mocked(resolvePageAgentIntegrationTools).mock.calls[0]![0];
    // In search mode, git_clone/list_pages are moved behind execute_tool and
    // vanish as top-level keys — this assertion only passes if the route
    // captured currentTools BEFORE applyToolExposureMode ran.
    expect(call.currentTools).toHaveProperty('git_clone');
    expect(call.currentTools).toHaveProperty('list_pages');
  });
});

// Route contracts stub authorization; policy decisions are covered by principal-permissions integration tests.
vi.mock('@/lib/auth/principal-permissions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/principal-permissions')>();
  const permissions = await import('@pagespace/lib/permissions/permissions');
  return { ...actual,
    canPrincipalViewPage: (auth: { userId: string }, resourceId: string) => permissions.canUserViewPage(credentialActor(auth.userId, null), resourceId),
    canPrincipalEditPage: (auth: { userId: string }, resourceId: string) => permissions.canUserEditPage(credentialActor(auth.userId, null), resourceId),
  };
});
