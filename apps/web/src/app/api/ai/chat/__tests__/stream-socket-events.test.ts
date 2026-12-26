/**
 * Verifies that the page AI chat route delegates streaming lifecycle
 * (registry, DB persistence, socket broadcasts) to createStreamLifecycle and
 * routes chunk/finish/abort/error events through the returned handle.
 *
 * Internal lifecycle behaviors (DB shape, conflict refresh, broadcast ordering)
 * live in stream-lifecycle.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const {
  mockCreateStreamLifecycle,
  mockLifecycleFinish,
  mockBroadcastChatUserMessage,
  mockSaveMessageToDatabase,
  mockGetConversation,
  mockHasConflictingMessageOwner,
  mockTakeOverConversationStreams,
  mockCreateConversation,
  mockAutoTitleConversation,
  mockRespondWithHelpAnswer,
  mockCanConsumeAI,
} = vi.hoisted(() => ({
  mockCreateStreamLifecycle: vi.fn(),
  mockLifecycleFinish: vi.fn(),
  mockBroadcastChatUserMessage: vi.fn().mockResolvedValue(undefined),
  mockSaveMessageToDatabase: vi.fn().mockResolvedValue(undefined),
  mockGetConversation: vi.fn().mockResolvedValue(null), // default: legacy (no row) → broadcast
  mockHasConflictingMessageOwner: vi.fn().mockResolvedValue(false),
  mockTakeOverConversationStreams: vi.fn().mockResolvedValue({ aborted: [], reconciled: [] }),
  mockCreateConversation: vi.fn().mockResolvedValue(undefined),
  mockAutoTitleConversation: vi.fn().mockResolvedValue(undefined),
  mockRespondWithHelpAnswer: vi.fn().mockResolvedValue(new Response('', { status: 200 })),
  mockCanConsumeAI: vi.fn().mockResolvedValue({ allowed: true, reason: 'unlimited' }),
}));

interface MockUIStreamOptions {
  execute?: (ctx: Record<string, unknown>) => Promise<void> | void;
  onFinish?: (result: { responseMessage: unknown }) => Promise<void> | void;
  originalMessages?: unknown[];
  generateId?: () => string;
}
interface MockStreamTextOptions {
  onChunk?: (ctx: { chunk: Record<string, unknown> }) => void;
  onAbort?: () => void;
}
const captured = vi.hoisted(() => ({
  createUIMessageStreamOptions: {} as MockUIStreamOptions,
  streamTextOptions: {} as MockStreamTextOptions,
}));

vi.mock('@/lib/ai/core/stream-takeover', () => ({
  takeOverConversationStreams: mockTakeOverConversationStreams,
}));

vi.mock('@/lib/ai/core/stream-lifecycle', () => ({
  createStreamLifecycle: mockCreateStreamLifecycle,
}));

vi.mock('@/lib/websocket', () => ({
  broadcastCreditsEvent: vi.fn(),
  broadcastChatUserMessage: mockBroadcastChatUserMessage,
}));

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn((result: unknown) => typeof result === 'object' && result !== null && 'error' in result),
  isMCPAuthResult: vi.fn((r: { tokenType?: string }) => r?.tokenType === 'mcp'),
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
  // G2 agent accounts: the real rule, so a session fixture yields its session id.
  authSessionIdOf: vi.fn<typeof import('@/lib/auth').authSessionIdOf>((result) => (result.tokenType === 'session' ? result.sessionId : undefined)),
  canPrincipalViewPage: vi.fn(async (auth: { userId: string }, pageId: string) => {
    const { canUserViewPage } = await import('@pagespace/lib/permissions/permissions');
    return canUserViewPage(credentialActor(auth.userId, null), pageId);
  }),
  canPrincipalEditPage: vi.fn(async (auth: { userId: string }, pageId: string) => {
    const { canUserEditPage } = await import('@pagespace/lib/permissions/permissions');
    return canUserEditPage(credentialActor(auth.userId, null), pageId);
  }),
}));

vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
  canUserViewPage: vi.fn().mockResolvedValue(true),
  canUserEditPage: vi.fn().mockResolvedValue(true),
}));

vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({
  getActorInfo: vi.fn().mockResolvedValue({ actorEmail: 'test@test.com', actorDisplayName: 'Test' }),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    ai: {
      info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), trace: vi.fn(),
      child: vi.fn(() => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), trace: vi.fn() })),
    },
  },
  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
  logPerformance: vi.fn(),
}));

vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));

// Read dynamically (not closure-captured) by the `for('update').limit()` mock
// below, so a test can simulate a concurrent History-delete committing
// between the route's early ownership check and its late, lock-guarded
// re-check — flip false, call POST, flip back in the next test's beforeEach.
const mockConversationActiveAtLockTime = vi.hoisted(() => ({ current: true }));
// Separate from the flag above: false simulates NO row at all (the eager
// createConversation() call for a brand-new conversation failed, tolerated
// as best-effort) rather than a row that exists and is explicitly inactive
// — the two must be told apart (round 10 review finding).
const mockConversationRowExistsAtLockTime = vi.hoisted(() => ({ current: true }));
// The round-12 in-transaction claim insert (`.insert(conversations).values(...)
// .onConflictDoNothing().returning(...)`), reached only when the flag above is
// false. Defaults to "this insert won, row is active" so the round-10/11
// no-row tests keep proceeding normally; a test simulating a concurrent
// winner sets this to `[]` (conflict — nothing returned) and relies on the
// `for('update').limit()` mock above for the follow-up winner re-select.
const mockConversationClaimInsertRows = vi.hoisted(() => ({ current: [{ isActive: true }] as Array<{ isActive: boolean }> }));

vi.mock('@pagespace/db/db', () => {
  // Reused inside `transaction()`'s callback too — `tx` needs the identical
  // shape as `db` since `saveMessageToDatabase`'s `dbClient` override (and
  // the route's own locked active-conversation SELECT, run immediately
  // before the first message's persist) run against whichever one the
  // caller passed in.
  const makeDbLike = () => ({
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          then: <T>(
            resolve?: ((value: (typeof mockDbRow)[]) => T | PromiseLike<T>) | null,
            reject?: ((reason: unknown) => T | PromiseLike<T>) | null,
          ) => Promise.resolve([mockDbRow]).then(resolve, reject),
          orderBy: vi.fn().mockResolvedValue([]),
          limit: vi.fn().mockResolvedValue([{ displayName: 'Profile User', drivePrompt: null }]),
          // The route's atomic active-conversation re-check — active by
          // default so the happy-path tests below don't each need their
          // own override.
          for: vi.fn(() => ({
            limit: vi.fn(() =>
              Promise.resolve(
                mockConversationRowExistsAtLockTime.current
                  ? [{ isActive: mockConversationActiveAtLockTime.current }]
                  : [],
              ),
            ),
          })),
        })),
      })),
    })),
    // Server Stream Durability epic PR 2: assistant placeholder row insert at
    // stream start (a plain, directly-awaited insert). Round 12's in-
    // transaction claim insert for a missing conversations row additionally
    // chains `.onConflictDoNothing().returning(...)` off the same `values()`
    // call — the returned object supports both: awaiting it directly
    // resolves like the plain insert, and it also exposes the chain.
    insert: vi.fn(() => ({
      values: vi.fn(() => {
        const chain = {
          then: <T>(
            resolve?: ((value: undefined) => T | PromiseLike<T>) | null,
            reject?: ((reason: unknown) => T | PromiseLike<T>) | null,
          ) => Promise.resolve(undefined).then(resolve, reject),
          onConflictDoNothing: vi.fn(() => ({
            returning: vi.fn(() => {
              const rows = mockConversationClaimInsertRows.current;
              // An empty result means a CONCURRENT insert won the conflict —
              // which by definition means a row exists now, for the
              // production code's own follow-up winner re-select (via the
              // same for('update').limit() mock above) to find.
              if (rows.length === 0) mockConversationRowExistsAtLockTime.current = true;
              return Promise.resolve(rows);
            }),
          })),
        };
        return chain;
      }),
    })),
  });

  const dbLike = makeDbLike();
  // A transaction runs its callback against a FRESH db-like object, same as
  // a real transaction's `tx` is a distinct client from `db`.
  const transaction = vi.fn(async (callback: (tx: ReturnType<typeof makeDbLike>) => Promise<unknown>) => {
    return callback(makeDbLike());
  });

  return {
    db: { ...dbLike, transaction },
    // startGenerationExclusive's advisory lock: always free, so takeover+lifecycle-create run
    // exactly as before. Its own retry/degrade behavior is covered by
    // start-generation-exclusive.test.ts — this file only verifies this route wires it in.
    getAdvisoryLockPool: vi.fn(() => ({
      connect: vi.fn(async () => ({
        query: vi.fn().mockResolvedValue({ rows: [{ acquired: true }] }),
        release: vi.fn(),
      })),
    })),
  };
});

vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
  ne: vi.fn(),
  and: vi.fn(),
  // Pulled in transitively by the message-repository module graph
  // (conversation-rev's sql).
  sql: vi.fn(),
  exists: vi.fn(),
  desc: vi.fn(),
  lt: vi.fn(),
  gt: vi.fn(),
  isNull: vi.fn(),
  isNotNull: vi.fn(),
  inArray: vi.fn(),
}));

// The repository choke point (SSoT Phase 2), shimmed to preserve this file's
// assertion surface: beforeSave runs against the mocked db's transaction
// (exactly like the real repository), and the raw write forwards to
// mockSaveMessageToDatabase — the same spy the route used to call directly.
vi.mock('@/lib/repositories/message-repository', async () => {
  const { db } = await import('@pagespace/db/db');
  type Tx = {
    select: (...a: unknown[]) => {
      from: (...a: unknown[]) => {
        where: (...a: unknown[]) => { for: (...a: unknown[]) => { limit: (n: number) => Promise<Array<{ isActive: boolean }>> } };
      };
    };
    insert: (...a: unknown[]) => { values: (...a: unknown[]) => PromiseLike<unknown> };
  };
  type SaveArgs = Record<string, unknown> & {
    beforeSave?: (tx: Tx) => Promise<unknown>;
  };
  return {
    messageRepository: {
      savePageMessage: vi.fn(async (args: SaveArgs) => {
        const saved = await (db as unknown as { transaction: (fn: (tx: Tx) => Promise<boolean>) => Promise<boolean> }).transaction(
          async (tx) => {
            if (args.beforeSave) {
              const r = await args.beforeSave(tx);
              if (r === false) return false;
              if (r && typeof r === 'object' && (r as { proceed?: boolean }).proceed === false) return false;
            }
            const { beforeSave: _b, triggeredBy: _t, ...rest } = args;
            await mockSaveMessageToDatabase({ ...rest, dbClient: tx });
            return true;
          },
        );
        return { saved, rev: 1 };
      }),
      insertPageStreamingPlaceholder: vi.fn(async (args: { messageId: string; pageId: string; conversationId: string }) => {
        const inserted = await (db as unknown as { transaction: (fn: (tx: Tx) => Promise<boolean>) => Promise<boolean> }).transaction(
          async (tx) => {
            const [row] = await tx.select({}).from({}).where({}).for('update').limit(1);
            if (row && !row.isActive) return false;
            await tx.insert({}).values({ id: args.messageId, status: 'streaming' });
            return true;
          },
        );
        return { inserted };
      }),
      // The route's history load goes through the repository since the reader
      // cutover (epic "Agent-Session Single Source of Truth", Phase 4 / D6,
      // PR 12): the raw `chat_messages` SELECT became
      // `getPageConversationMessages` against the unified `messages` table.
      getPageConversationMessages: vi.fn().mockResolvedValue([]),
    },
  };
});
vi.mock('@pagespace/db/schema/auth', () => ({ users: { id: 'id' } }));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id' },
  drives: { id: 'id', drivePrompt: 'drivePrompt' },
}));
vi.mock('@pagespace/db/schema/conversations', () => ({
  conversations: { id: 'id', isActive: 'isActive', type: 'type', contextId: 'contextId' },
  // Pulled in transitively by `unified-message-scope.ts` since the reader
  // cutover (epic "Agent-Session Single Source of Truth", Phase 4 / D6, PR 12).
  messages: { id: 'id', conversationId: 'conversationId', isActive: 'isActive', pageId: 'pageId', status: 'status', createdAt: 'createdAt' },
}));
vi.mock('@pagespace/db/schema/members', () => ({
  userProfiles: { userId: 'userId', displayName: 'displayName' },
}));

vi.mock('@/lib/subscription/rate-limit-middleware', () => ({
  requiresProSubscription: vi.fn().mockReturnValue(false),
  createSubscriptionRequiredResponse: vi.fn(),
  createAdminRestrictedResponse: vi.fn(),
}));

vi.mock('@pagespace/lib/billing/credit-gate', () => ({
  canConsumeAI: mockCanConsumeAI,
}));

vi.mock('@/lib/ai/core/model-key-source', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/core/model-key-source')>()),
  resolveModelKeySource: vi.fn(),
  markManagedConversation: vi.fn(),
}));

vi.mock('@/lib/ai/core/help-responder', () => ({
  respondWithHelpAnswer: mockRespondWithHelpAnswer,
}));

vi.mock('@/lib/ai/core/provider-factory', () => ({
  createAIProvider: vi.fn().mockResolvedValue({ model: {} }),
  updateUserProviderSettings: vi.fn(),
  createProviderErrorResponse: vi.fn(),
  isProviderError: vi.fn().mockReturnValue(false),
}));
vi.mock('@/lib/ai/core/ai-tools', () => ({
  pageSpaceTools: {},
}));
vi.mock('@/lib/ai/core/message-utils', () => ({
  extractMessageContent: vi.fn().mockReturnValue('test content'),
  extractToolCalls: vi.fn().mockReturnValue([]),
  extractToolResults: vi.fn().mockReturnValue([]),
  saveMessageToDatabase: mockSaveMessageToDatabase,
  sanitizeMessagesForModel: vi.fn().mockReturnValue([]),
  convertDbMessageToUIMessage: vi.fn(),
}));
vi.mock('@/lib/ai/core/mention-processor', () => ({
  processMentionsInMessage: vi.fn().mockReturnValue({ mentions: [], pageIds: [] }),
  buildMentionSystemPrompt: vi.fn().mockReturnValue(''),
}));
vi.mock('@/lib/ai/core/timestamp-utils', () => ({
  buildTimestampSystemPrompt: vi.fn().mockReturnValue(''),
}));
vi.mock('@/lib/ai/core/system-prompt', () => ({
  buildSystemPrompt: vi.fn().mockReturnValue(''),
  buildPersonalizationPrompt: vi.fn().mockReturnValue(''),
}));
vi.mock('@/lib/ai/core/tool-filtering', () => ({
  filterToolsForSandboxTier: vi.fn((tools: unknown) => tools),
  filterToolsForEphemeralWorkspace: vi.fn((tools: unknown) => tools),
  filterToolsForSandboxEnablement: vi.fn((tools: unknown) => tools),
  filterToolsForAgentAllowlist: vi.fn((tools: unknown) => tools),
  // G2 agent accounts: identity passthrough (the credential plane is not configured in these fixtures).
  filterToolsForAgentAccounts: vi.fn((tools: unknown) => tools),
  filterToolsForReadOnly: vi.fn().mockReturnValue({}),
  filterToolsForWebSearch: vi.fn().mockReturnValue({}),
  filterToolsForMcpScope: vi.fn().mockReturnValue({}),
  buildPageAITools: vi.fn().mockReturnValue({}),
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
  sanitizeToolNamesForProvider: vi.fn((t: unknown) => t),
}));
vi.mock('@/lib/ai/core/personalization-utils', () => ({
  getUserPersonalization: vi.fn().mockResolvedValue(null),
}));
vi.mock('ai', () => ({
  streamText: vi.fn().mockImplementation((options: MockStreamTextOptions) => {
    captured.streamTextOptions = options;
    return {
      toUIMessageStream: () => (async function* () {})(),
      totalUsage: Promise.resolve({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
      steps: Promise.resolve([]),
      finishReason: Promise.resolve('stop'),
      response: Promise.resolve({ messages: [] }),
    };
  }),
  convertToModelMessages: vi.fn().mockReturnValue([]),
  stepCountIs: vi.fn(),
  hasToolCall: vi.fn(() => () => false),
  tool: vi.fn((config: unknown) => config),
  createUIMessageStream: vi.fn().mockImplementation((options: MockUIStreamOptions) => {
    captured.createUIMessageStreamOptions = options;
    return {};
  }),
  createUIMessageStreamResponse: vi.fn().mockReturnValue(new Response('', { status: 200 })),
}));

vi.mock('@paralleldrive/cuid2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@paralleldrive/cuid2')>()),
  createId: vi.fn().mockReturnValue('test-message-id'),
  init: vi.fn(() => vi.fn(() => 'test-cuid')),
}));

vi.mock('@/lib/logging/mask', () => ({
  maskIdentifier: vi.fn((id: string) => `***${id.slice(-3)}`),
}));

vi.mock('@/lib/repositories/conversation-repository', () => ({
  conversationRepository: {
    getConversation: mockGetConversation,
    hasConflictingMessageOwner: mockHasConflictingMessageOwner,
    createConversation: mockCreateConversation,
    autoTitleConversation: mockAutoTitleConversation,
  },
}));

vi.mock('@pagespace/lib/monitoring/activity-tracker', () => ({ trackFeature: vi.fn() }));

vi.mock('@pagespace/lib/monitoring/ai-monitoring', () => ({
  AIMonitoring: { trackUsage: vi.fn(), trackToolUsage: vi.fn() },
  extractOpenRouterCostDollars: vi.fn(() => undefined),
  extractOpenRouterGenerationIds: vi.fn(() => []),
  // $2 / $10 per million input / output tokens, and 4 chars per token.
  calculateCost: vi.fn((_model: string, input = 0, output = 0) => (input * 2 + output * 10) / 1e6),
  estimateTokens: vi.fn((text: string) => Math.ceil(text.length / 4)),
}));

// Deterministic hold: 3 cents reserved per chat call.
vi.mock('@pagespace/lib/monitoring/chat-pricing', () => ({
  estimateChatHoldCentsForModel: vi.fn(() => 3),
  calcStepCostDollars: vi.fn(() => 0),
  shouldAbortAfterStep: vi.fn(() => false),
}));

vi.mock('@/lib/mcp', () => ({ getMCPBridge: vi.fn() }));

vi.mock('@/services/api/page-mutation-service', () => ({
  applyPageMutation: vi.fn(),
  PageRevisionMismatchError: class extends Error {},
}));

vi.mock('@/lib/ai/core/stream-abort-registry', () => ({
  attachStreamFinisher: vi.fn(),
  createStreamAbortController: vi.fn().mockReturnValue({ streamId: 'stream_123', signal: new AbortController().signal }),
  removeStream: vi.fn(),
  STREAM_ID_HEADER: 'x-stream-id',
}));

vi.mock('@/lib/ai/core/validate-image-parts', () => ({
  validateUserMessageFileParts: vi.fn().mockReturnValue({ valid: true }),
  hasFileParts: vi.fn().mockReturnValue(false),
}));

vi.mock('@/lib/ai/core/model-capabilities', () => ({
  getModelCapabilities: vi.fn().mockResolvedValue({}),
  hasVisionCapability: vi.fn().mockReturnValue(true),
  hasPdfInputCapability: vi.fn().mockReturnValue(false),
  getToolMediaCapabilities: vi.fn().mockReturnValue({ hasVision: true, hasPdfInput: false, hasToolResultMedia: true }),
  DEFAULT_IMAGE_MODEL: 'google/gemini-3.1-flash-image',
}));

vi.mock('@/lib/ai/core/ai-providers-config', () => ({
  isModelAllowedForTier: vi.fn().mockReturnValue(true),
  ONPREM_ALLOWED_PROVIDERS: new Set<string>(['ollama', 'lmstudio', 'azure_openai']),
  DYNAMIC_MODEL_PROVIDERS: new Set<string>(['ollama', 'lmstudio']),
  ADMIN_ONLY_PROVIDERS: new Set<string>([]),
  DEFAULT_PROVIDER: 'openai',
  DEFAULT_MODEL: 'openai/gpt-5.4-nano',
  resolveProviderModel: vi.fn((sp: string, sm: string) => ({
    provider: sp && sm ? sp : 'openai',
    model: sm || 'openai/gpt-5.4-nano',
  })),
}));

vi.mock('@/lib/ai/core/tool-utils', () => ({
  mergeToolSets: vi.fn((a: Record<string, unknown>, b: Record<string, unknown>) => ({ ...a, ...b })),
}));

vi.mock('@/lib/ai/tools/finish-tool', () => ({
  finishTool: {},
  FINISH_TOOL_NAME: 'finish',
}));

vi.mock('@/lib/ai/core/stream-pipe-utils', () => ({
  pipeUIMessageStreamStrippingStart: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/ai/core/integration-tool-resolver', () => ({
  resolvePageAgentIntegrationTools: vi.fn().mockResolvedValue({}),
}));

import { POST } from '../route';
import { ContentBlockedError } from '@pagespace/lib/content-safety/policy';
import { extractMessageContent } from '@/lib/ai/core/message-utils';
import { authenticateRequestWithOptions } from '@/lib/auth';
import type { SessionAuthResult } from '@/lib/auth';
import { MAX_BROWSER_SESSION_ID_LENGTH } from '@/lib/ai/core/browser-session-id-validation';
import { createStreamAbortController } from '@/lib/ai/core/stream-abort-registry';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { streamText, type UIMessageChunk } from 'ai';
import { AIMonitoring } from '@pagespace/lib/monitoring/ai-monitoring';
import { createAIProvider } from '@/lib/ai/core/provider-factory';
import { markManagedConversation, resolveModelKeySource } from '@/lib/ai/core/model-key-source';
import { pipeUIMessageStreamStrippingStart } from '@/lib/ai/core/stream-pipe-utils';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

/** A signal that reports aborted=true — simulates onAbort having already fired. */
const abortedSignal = (): AbortSignal => {
  const ac = new AbortController();
  ac.abort();
  return ac.signal;
};

const mockDbRow = {
  id: 'page-1',
  title: 'Test Page',
  systemPrompt: null,
  enabledTools: null,
  aiProvider: 'openai',
  aiModel: 'openai/gpt-5.4-nano',
  driveId: 'drive-1',
  includeDrivePrompt: false,
  includePageTree: false,
  pageTreeScope: null,
  revision: 0,
  name: 'Auth User',
  currentAiProvider: 'openai',
  currentAiModel: 'openai/gpt-5.4-nano',
  subscriptionTier: 'free',
  timezone: 'UTC',
  displayName: 'Profile User',
  drivePrompt: null,
};

const mockAuth = (): SessionAuthResult => ({
  userId: 'user-1',
  tokenVersion: 0,
  tokenType: 'session',
  sessionId: 'sess-1',
  role: 'user',
  adminRoleVersion: 0,
});

/**
 * A stand-in for the lifecycle's frame channel.
 *
 * The turn strategies hand the SDK stream to the pump and serve the response by SUBSCRIBING
 * to this — so a mocked lifecycle has to carry one or the route cannot build a response at
 * all. Only the surface `pumpAndRespond` touches is modelled; the channel's real behaviour is
 * covered in stream-channel.test.ts, and the reduction in foldChunksToParts.test.ts.
 */
const makeFakeChannel = () => {
  const frames: unknown[] = [];
  return {
    messageId: 'msg-1',
    get nextSeq() { return frames.length; },
    firstAvailableSeq: 0,
    finished: false,
    aborted: false,
    subscriberCount: 0,
    append: (chunk: unknown) => { frames.push(chunk); },
    finish: () => {},
    getFrames: () => frames.slice(),
    subscribe: () => () => {},
    subscribeReadable: () => new ReadableStream({ start(c) { c.close(); } }),
  } as never;
};


// A real cuid: POST /api/ai/chat only ever CREATES a conversation from a cuid.
const CONV_ID = 'clhjx7xu5e4yhlvpfs3h7xea';

const makeRequest = (overrides: { browserSessionId?: string | null; conversationId?: string } = {}) => {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'content-length': '200',
  };
  if (overrides.browserSessionId !== null) {
    headers['X-Browser-Session-Id'] = overrides.browserSessionId ?? 'session-1';
  }
  return new Request('https://example.com/api/ai/chat', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      messages: [{ id: 'msg_1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }],
      chatId: 'page-1',
      conversationId: overrides.conversationId ?? CONV_ID,
      selectedProvider: 'openai',
      selectedModel: 'openai/gpt-5.4-nano',
    }),
  });
};

const mockResponseMessage = {
  id: 'test-message-id',
  role: 'assistant' as const,
  parts: [{ type: 'text', text: 'Hello' }],
};

describe('POST /api/ai/chat — lifecycle handoff', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    captured.createUIMessageStreamOptions = {};
    captured.streamTextOptions = {};
    // clearAllMocks() clears CALLS, not IMPLEMENTATIONS. Seven tests below use mockResolvedValue
    // (not ...Once), so without these two lines each one leaked its fixture into every later test
    // — including the lifecycle-invocation test, which was silently running against an
    // already-owned conversation instead of the intended "no row" default. It passed either way,
    // which is exactly why nobody noticed.
    mockGetConversation.mockResolvedValue(null);
    mockHasConflictingMessageOwner.mockResolvedValue(false);
    mockTakeOverConversationStreams.mockResolvedValue({ aborted: [], reconciled: [] });
    mockConversationActiveAtLockTime.current = true;
    mockConversationRowExistsAtLockTime.current = true;
    mockConversationClaimInsertRows.current = [{ isActive: true }];
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuth());
    vi.mocked(resolveModelKeySource).mockResolvedValue({ source: 'managed' });
    vi.mocked(markManagedConversation).mockResolvedValue(undefined);
    mockCreateStreamLifecycle.mockResolvedValue({
      channel: makeFakeChannel(),
      finish: mockLifecycleFinish,
      getParts: vi.fn().mockResolvedValue([]),
    });
  });

  describe('content blocklist', () => {
    it('given the user-message save refuses a blocklisted attachment, should return the neutral 422 and never reach the model', async () => {
      mockSaveMessageToDatabase.mockRejectedValueOnce(new ContentBlockedError('ab'.repeat(32)));

      const response = await POST(makeRequest());

      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error: "This file can't be uploaded" });
      expect(streamText).not.toHaveBeenCalled();
    });
  });

  describe('X-Browser-Session-Id contract', () => {
    it('given a missing X-Browser-Session-Id header, should return 400 before invoking the lifecycle', async () => {
      const response = await POST(makeRequest({ browserSessionId: null }));

      expect(response.status).toBe(400);
      expect(mockCreateStreamLifecycle).not.toHaveBeenCalled();
    });

    it('given an X-Browser-Session-Id header longer than the cap, should return 400 before invoking the lifecycle', async () => {
      const oversized = 'a'.repeat(MAX_BROWSER_SESSION_ID_LENGTH + 1);
      const response = await POST(makeRequest({ browserSessionId: oversized }));

      expect(response.status).toBe(400);
      expect(mockCreateStreamLifecycle).not.toHaveBeenCalled();
    });

    it('given an X-Browser-Session-Id header at exactly the cap, should accept and invoke the lifecycle', async () => {
      const maxLength = 'a'.repeat(MAX_BROWSER_SESSION_ID_LENGTH);
      await POST(makeRequest({ browserSessionId: maxLength }));

      expect(mockCreateStreamLifecycle).toHaveBeenCalledWith(
        expect.objectContaining({ browserSessionId: maxLength }),
      );
    });
  });

  // AC3 step 3. The client used to send a `${pageId}-default` sentinel for a brand-new
  // chat and this route accepted it unvalidated, minting a real conversations row under
  // that id — which the client then refused to load back, stranding the history.
  describe('conversationId validation', () => {
    it('given a non-cuid conversationId with no existing row, should 400 rather than create a conversation from it', async () => {
      mockGetConversation.mockResolvedValueOnce(null);

      const response = await POST(makeRequest({ conversationId: 'page-1-default' }));

      expect(response.status).toBe(400);
      expect(mockCreateStreamLifecycle).not.toHaveBeenCalled();
    });

    // The migration-free recovery path: those sentinel rows EXIST in production, the
    // client now loads them, and it will keep POSTing that id. A bare isCuid reject
    // would lock those users out of the conversation we just gave them back.
    it('given a legacy non-cuid conversationId that DOES exist, should accept it and stream normally', async () => {
      mockGetConversation.mockResolvedValue({ type: 'page', id: 'page-1-default', userId: 'user-1', isShared: false, contextId: 'page-1' });

      const response = await POST(makeRequest({ conversationId: 'page-1-default' }));

      expect(response.status).not.toBe(400);
      expect(mockCreateStreamLifecycle).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: 'page-1-default' }),
      );
    });

    it('given a cuid conversationId with no existing row, should allow it (a cuid may always create)', async () => {
      mockGetConversation.mockResolvedValue(null);

      await POST(makeRequest({ conversationId: CONV_ID }));

      expect(mockCreateStreamLifecycle).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: CONV_ID }),
      );
    });
  });

  // The history load is keyed on (pageId, conversationId) with NO user filter, so an id
  // that resolves to someone else's conversation reads their private history into the
  // model context and appends this user's message to it. `${pageId}-default` is derived
  // from the page id, so it is *guessable* by any member with edit access — this guard
  // is what stops that.
  describe('conversationId authorization', () => {
    it('given an existing conversation owned by ANOTHER user and not shared, should 403', async () => {
      mockGetConversation.mockResolvedValue({
        type: 'page',
        id: 'page-1-default', userId: 'someone-else', isShared: false, contextId: 'page-1',
      });

      const response = await POST(makeRequest({ conversationId: 'page-1-default' }));

      expect(response.status).toBe(403);
      expect(mockCreateStreamLifecycle).not.toHaveBeenCalled();
    });

    it('given an existing conversation owned by another user but explicitly SHARED, should allow it AND propagate isShared', async () => {
      mockGetConversation.mockResolvedValue({
        type: 'page',
        id: CONV_ID, userId: 'someone-else', isShared: true, contextId: 'page-1',
      });

      const response = await POST(makeRequest({ conversationId: CONV_ID }));

      expect(response.status).not.toBe(403);
      // NOT just `toHaveBeenCalled()`. `isShared` rides the chat:stream_start broadcast, and
      // useChannelStreamSocket DROPS a co-member's stream when it is false — so this flag is the
      // sole signal that makes a shared conversation visible to anyone but its owner. Asserting
      // only that the lifecycle was called let a hardcoded `false` pass every test in the suite
      // while every shared conversation went dark for every co-member.
      expect(mockCreateStreamLifecycle).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: CONV_ID, isShared: true }),
      );
    });

    it('given an existing conversation belonging to a DIFFERENT page, should 403', async () => {
      mockGetConversation.mockResolvedValue({
        type: 'page',
        id: CONV_ID, userId: 'user-1', isShared: false, contextId: 'some-other-page',
      });

      const response = await POST(makeRequest({ conversationId: CONV_ID }));

      expect(response.status).toBe(403);
      expect(mockCreateStreamLifecycle).not.toHaveBeenCalled();
    });

    // Fail closed on the LEGACY shape too: a conversation whose messages predate the
    // conversations table has messages under its id and NO row, so an existence-only
    // check would skip the ownership guard entirely — letting a caller read another
    // user's history into their model context, append to it, and (since takeover aborts
    // as the stream's owner) abort its stream.
    it('given a cuid with no conversations row but messages owned by ANOTHER user (legacy), should 403', async () => {
      mockGetConversation.mockResolvedValue(null);
      mockHasConflictingMessageOwner.mockResolvedValueOnce(true);

      const response = await POST(makeRequest({ conversationId: CONV_ID }));

      expect(response.status).toBe(403);
      expect(mockCreateStreamLifecycle).not.toHaveBeenCalled();
    });

    // A `type='page'` row may carry a NULL contextId only because
    // `conversations_page_context_present_chk` shipped NOT VALID, grandfathering
    // pre-existing rows — and an owner must never be locked out of their own row by a
    // historically-unset column. That tolerance is now scoped to `type='page'` AND to
    // the owner; the un-scoped version was the defect, because a `type='global'` row
    // has a NULL contextId BY CHECK and so belonged to every page. See
    // `conversation-page-binding.test.ts` for the whole type matrix.
    it('given the caller OWNS a conversation whose contextId is null, should allow it', async () => {
      mockGetConversation.mockResolvedValue({
        type: 'page',
        id: CONV_ID, userId: 'user-1', isShared: false, contextId: null,
      });

      const response = await POST(makeRequest({ conversationId: CONV_ID }));

      expect(response.status).not.toBe(403);
      expect(mockCreateStreamLifecycle).toHaveBeenCalled();
    });

    // A conversation whose CANONICAL row is history-deleted (isActive: false) must never
    // accept a new message: the send would appear to succeed while the row stays excluded
    // from every open/closed session listing, leaving the new transcript unreachable once
    // the stale pane refreshes (review finding — chatgpt-codex-connector on PR #2296, filed
    // after History-delete was changed to deactivate the canonical row, not just its
    // messages).
    it('given an existing conversation row that is isActive: false (history-deleted), should 404 and never invoke the lifecycle', async () => {
      mockGetConversation.mockResolvedValue({
        type: 'page',
        id: CONV_ID, userId: 'user-1', isShared: false, contextId: 'page-1', isActive: false,
      });

      const response = await POST(makeRequest({ conversationId: CONV_ID }));

      expect(response.status).toBe(404);
      expect(mockCreateStreamLifecycle).not.toHaveBeenCalled();
    });

    it('given an existing conversation row that is isActive: true, should NOT be rejected on that basis', async () => {
      mockGetConversation.mockResolvedValue({
        type: 'page',
        id: CONV_ID, userId: 'user-1', isShared: false, contextId: 'page-1', isActive: true,
      });

      const response = await POST(makeRequest({ conversationId: CONV_ID }));

      expect(response.status).not.toBe(404);
      expect(mockCreateStreamLifecycle).toHaveBeenCalled();
    });

    // The race the isActive: false check above cannot catch on its own: the
    // conversation looks active at the EARLY ownership check (this test's
    // mockGetConversation), but a concurrent History-delete commits sometime
    // in the credit-gate/mention/command-resolution work that follows —
    // before saveMessageToDatabase runs. The atomic, lock-guarded re-check
    // immediately adjacent to that write (not the early snapshot) is what
    // must catch this (review finding — chatgpt-codex-connector and
    // coderabbitai on PR #2299).
    it('given the conversation looked active at the early check but a concurrent History-delete committed before the message write, should 404 and never invoke the lifecycle', async () => {
      mockGetConversation.mockResolvedValue({
        type: 'page',
        id: CONV_ID, userId: 'user-1', isShared: false, contextId: 'page-1', isActive: true,
      });
      mockConversationActiveAtLockTime.current = false;

      const response = await POST(makeRequest({ conversationId: CONV_ID }));

      expect(response.status).toBe(404);
      expect(mockCreateStreamLifecycle).not.toHaveBeenCalled();
    });

    // round 11 review finding — chatgpt-codex-connector on PR #2299: a LEGACY
    // conversation (messages exist, but no `conversations` row — the early
    // ownership check's mockGetConversation resolves null, same as a
    // genuinely brand-new one) has its row created by the EAGER, best-effort
    // createConversation() call a few lines below that check. The guard used
    // to be gated on the early null snapshot and skip the lock entirely for
    // this case — missing the window between that eager create succeeding
    // and this write, where a concurrent History-delete could land with
    // nothing to catch it. The guard now always runs; a row that exists NOW
    // (even though the early snapshot found none) and is inactive must still
    // 404.
    it('given a legacy conversation whose row the eager createConversation() call just produced, but a concurrent History-delete then deactivated it before this write, should 404', async () => {
      mockGetConversation.mockResolvedValue(null); // legacy: no row at the early check
      mockConversationRowExistsAtLockTime.current = true; // ...but the eager create found/made one
      mockConversationActiveAtLockTime.current = false; // ...and it's now inactive

      const response = await POST(makeRequest({ conversationId: CONV_ID }));

      expect(response.status).toBe(404);
      expect(mockCreateStreamLifecycle).not.toHaveBeenCalled();
    });

    // round 12 review finding — chatgpt-codex-connector on PR #2299: `FOR
    // UPDATE` on a SELECT that returns zero rows locks nothing at all — the
    // round 10/11 "no row → proceed" tolerance closed the wrong-rejection
    // bug but reopened a DIFFERENT one: with nothing locked, a concurrent
    // create-then-delete for the same conversationId had no serialization
    // to catch it. The write must now claim/create the row INSIDE this same
    // transaction so something is actually locked before proceeding.
    it('given no row exists and this transaction wins the claim-insert, should proceed (not reject)', async () => {
      mockGetConversation.mockResolvedValue(null);
      mockConversationRowExistsAtLockTime.current = false;
      mockConversationClaimInsertRows.current = [{ isActive: true }]; // this insert wins

      const response = await POST(makeRequest({ conversationId: CONV_ID }));

      expect(response.status).not.toBe(404);
      expect(mockCreateStreamLifecycle).toHaveBeenCalled();
    });

    it('given no row exists and a CONCURRENT insert wins the claim race, should re-check the winner and 404 if it is inactive', async () => {
      mockGetConversation.mockResolvedValue(null);
      mockConversationRowExistsAtLockTime.current = false; // no row at the FIRST select
      mockConversationClaimInsertRows.current = []; // conflict — someone else's insert won
      mockConversationActiveAtLockTime.current = false; // ...and the winner's row is inactive

      const response = await POST(makeRequest({ conversationId: CONV_ID }));

      expect(response.status).toBe(404);
      expect(mockCreateStreamLifecycle).not.toHaveBeenCalled();
    });
  });

  // The user-message write's atomic re-check above only covers that ONE write. The
  // 'streaming' placeholder row inserted right after createStreamLifecycle resolves is a
  // SEPARATE, later write, with its own window for a concurrent History-delete to land in
  // between (review finding — chatgpt-codex-connector on PR #2299, round 7).
  describe('assistant placeholder row (stream start) — atomic re-check', () => {
    it('given the conversation looked active through the message write but a concurrent History-delete commits before the placeholder insert, should skip the insert without failing the request', async () => {
      mockGetConversation.mockResolvedValue({
        type: 'page',
        id: CONV_ID, userId: 'user-1', isShared: false, contextId: 'page-1', isActive: true,
      });
      mockCreateStreamLifecycle.mockImplementationOnce(async () => {
        // The user-message write above already ran (and saw isActive: true) by this
        // point — flipping here simulates the delete committing in the window between
        // that write and this stream-start placeholder insert.
        mockConversationActiveAtLockTime.current = false;
        return {
          channel: makeFakeChannel(),
          finish: mockLifecycleFinish,
          getParts: vi.fn().mockResolvedValue([]),
        };
      });

      const response = await POST(makeRequest({ conversationId: CONV_ID }));

      // Best-effort, same as an insert failure: the generation still proceeds.
      expect(response.status).not.toBe(404);
      expect(mockCreateStreamLifecycle).toHaveBeenCalled();
      expect(loggers.ai.warn).toHaveBeenCalledWith(
        'AI Chat API: skipped placeholder assistant row, conversation no longer active',
        expect.objectContaining({ conversationId: CONV_ID }),
      );
    });

    it('given the conversation is still active at placeholder-insert time, should NOT skip (no false-positive warning)', async () => {
      mockGetConversation.mockResolvedValue({
        type: 'page',
        id: CONV_ID, userId: 'user-1', isShared: false, contextId: 'page-1', isActive: true,
      });

      await POST(makeRequest({ conversationId: CONV_ID }));

      expect(loggers.ai.warn).not.toHaveBeenCalledWith(
        'AI Chat API: skipped placeholder assistant row, conversation no longer active',
        expect.anything(),
      );
    });

    // round 10 review finding — chatgpt-codex-connector on PR #2299: a
    // brand-new conversation's eager createConversation() call (tolerated
    // best-effort) can fail, leaving NO row in `conversations` at all —
    // distinct from a row that exists and was explicitly deactivated by a
    // History delete. Treating "no row" the same as "inactive" here would
    // silently drop the assistant's reply while the user's own message
    // (saved via the unguarded new-conversation path) still persists.
    it('given a brand-new conversation whose eager createConversation() call failed (no row exists), should NOT skip the placeholder insert', async () => {
      mockGetConversation.mockResolvedValue(null); // brand-new — no existing row
      mockConversationRowExistsAtLockTime.current = false;

      const response = await POST(makeRequest({ conversationId: CONV_ID }));

      expect(response.status).not.toBe(404);
      expect(loggers.ai.warn).not.toHaveBeenCalledWith(
        'AI Chat API: skipped placeholder assistant row, conversation no longer active',
        expect.anything(),
      );
    });
  });

  // AC5 — takeover, never 409. This route called takeOverConversationStreams and NOTHING asserted
  // it: the module was not even mocked, so the real function ran against a db mock with no
  // .update(), threw, and was swallowed by its own catch. The call site could have been deleted
  // and every test would still have passed.
  describe('per-conversation takeover (AC5)', () => {
    it('takes over the conversation before starting a new generation', async () => {
      await POST(makeRequest({ browserSessionId: 'session-7' }));

      expect(mockTakeOverConversationStreams).toHaveBeenCalledWith({
        conversationId: CONV_ID,
        channelId: 'page-1',
      });
    });

    it('takes over BEFORE creating the new lifecycle — the other order would abort the stream it just started', async () => {
      await POST(makeRequest({ browserSessionId: 'session-7' }));

      const takeoverAt = mockTakeOverConversationStreams.mock.invocationCallOrder[0];
      const lifecycleAt = mockCreateStreamLifecycle.mock.invocationCallOrder[0];
      expect(takeoverAt).toBeLessThan(lifecycleAt);
    });

    // Never 409. A rejection would SELF-LOCK the conversation: the terminal status write is
    // fire-and-forget and dies with its process, so a crashed generation leaves a permanently
    // 'streaming' row. The user would be locked out of their own chat.
    it('given a stream was already in flight, still proceeds — takeover, not rejection', async () => {
      mockTakeOverConversationStreams.mockResolvedValue({
        aborted: ['msg-previous'],
        reconciled: ['msg-previous'],
      });

      const response = await POST(makeRequest({ browserSessionId: 'session-7' }));

      expect(response.status).not.toBe(409);
      expect(mockCreateStreamLifecycle).toHaveBeenCalledTimes(1);
    });
  });

  describe('createStreamLifecycle invocation', () => {
    it('given a new AI stream, should construct the lifecycle with channel, conversation, user, displayName, and browserSessionId', async () => {
      await POST(makeRequest({ browserSessionId: 'session-7' }));

      expect(mockCreateStreamLifecycle).toHaveBeenCalledTimes(1);
      expect(mockCreateStreamLifecycle).toHaveBeenCalledWith({
        messageId: 'test-message-id',
        channelId: 'page-1',
        conversationId: CONV_ID,
        userId: 'user-1',
        answeredMessageId: 'msg_1',
        displayName: 'Profile User',
        browserSessionId: 'session-7',
        // Persisted on the row so an abort landing on ANY instance can resolve the streamId it was
        // handed in X-Stream-Id back to a stream. The registry that mints it is in-process.
        streamId: 'stream_123',
        isShared: false,
      });
    });
  });

  describe('user-message broadcast', () => {
    it('given a POST with a user message, should broadcast chat:user_message after the DB save resolves with the saved message and full envelope', async () => {
      mockGetConversation.mockResolvedValueOnce({ type: 'page', contextId: 'page-1', id: CONV_ID, userId: 'user-1', isShared: true });
      await POST(makeRequest({ browserSessionId: 'session-7' }));

      expect(mockBroadcastChatUserMessage).toHaveBeenCalledTimes(1);
      expect(mockBroadcastChatUserMessage).toHaveBeenCalledWith({
        message: { id: 'msg_1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] },
        pageId: 'page-1',
        conversationId: CONV_ID,
        triggeredBy: { userId: 'user-1', displayName: 'Profile User', browserSessionId: 'session-7' },
      });
    });

    it('given the user-message DB save rejects, should NOT broadcast chat:user_message', async () => {
      mockSaveMessageToDatabase.mockRejectedValueOnce(new Error('db down'));

      await POST(makeRequest());

      expect(mockBroadcastChatUserMessage).not.toHaveBeenCalled();
    });

    it('given broadcastChatUserMessage rejects, should not block the request', async () => {
      mockBroadcastChatUserMessage.mockRejectedValueOnce(new Error('socket dead'));

      await expect(POST(makeRequest())).resolves.toBeDefined();
    });
  });

  describe('conversation privacy gate on broadcast', () => {
    it('should NOT broadcast when conversation row is missing (fail closed)', async () => {
      mockCreateConversation.mockRejectedValueOnce(new Error('db down'));
      mockGetConversation.mockResolvedValueOnce(null);

      await POST(makeRequest({ conversationId: CONV_ID }));

      expect(mockBroadcastChatUserMessage).not.toHaveBeenCalled();
    });

    it('should broadcast when conversation isShared is true', async () => {
      mockGetConversation.mockResolvedValueOnce({
        type: 'page', contextId: 'page-1',
        id: CONV_ID, userId: 'other-user', isShared: true,
      });

      await POST(makeRequest({ conversationId: CONV_ID }));

      expect(mockBroadcastChatUserMessage).toHaveBeenCalledTimes(1);
    });

    it('should suppress broadcast when user owns a private conversation', async () => {
      mockGetConversation.mockResolvedValueOnce({
        type: 'page', contextId: 'page-1',
        id: CONV_ID, userId: 'user-1', isShared: false,
      });

      await POST(makeRequest({ conversationId: CONV_ID }));

      expect(mockBroadcastChatUserMessage).not.toHaveBeenCalled();
    });

    it('should suppress broadcast when private conversation is owned by someone else', async () => {
      mockGetConversation.mockResolvedValueOnce({
        type: 'page', contextId: 'page-1',
        id: CONV_ID, userId: 'other-user', isShared: false,
      });

      await POST(makeRequest({ conversationId: CONV_ID }));

      expect(mockBroadcastChatUserMessage).not.toHaveBeenCalled();
    });

    it('should omit mentionNotify from saveMessageToDatabase when isShared=false', async () => {
      mockGetConversation.mockResolvedValueOnce({
        type: 'page', contextId: 'page-1',
        id: CONV_ID, userId: 'user-1', isShared: false,
      });

      await POST(makeRequest({ conversationId: CONV_ID }));
      await captured.createUIMessageStreamOptions.onFinish?.({ responseMessage: mockResponseMessage });

      const saveCalls = mockSaveMessageToDatabase.mock.calls;
      const assistantSave = saveCalls.find((c: { role?: string }[]) => c[0]?.role === 'assistant');
      expect(assistantSave?.[0]?.mentionNotify).toBeUndefined();
    });

    it('should include mentionNotify in saveMessageToDatabase when isShared=true', async () => {
      mockGetConversation.mockResolvedValueOnce({
        type: 'page', contextId: 'page-1',
        id: CONV_ID, userId: 'user-1', isShared: true,
      });

      await POST(makeRequest({ conversationId: CONV_ID }));
      await captured.createUIMessageStreamOptions.onFinish?.({ responseMessage: mockResponseMessage });

      const saveCalls = mockSaveMessageToDatabase.mock.calls;
      const assistantSave = saveCalls.find((c: { role?: string }[]) => c[0]?.role === 'assistant');
      expect(assistantSave?.[0]?.mentionNotify).toBeDefined();
    });
  });

  describe('conversation auto-titling on first message', () => {
    it('given a session conversation and non-empty extracted content, calls autoTitleConversation with the derived title', async () => {
      mockGetConversation.mockResolvedValueOnce({ type: 'page', contextId: 'page-1', id: CONV_ID, userId: 'user-1', isShared: false });

      await POST(makeRequest({ conversationId: CONV_ID }));

      // extractMessageContent is fixture-mocked (always 'test content' by default —
      // see the module mock above); deriveConversationTitle is the real function.
      expect(mockAutoTitleConversation).toHaveBeenCalledWith(CONV_ID, 'test content');
    });

    it('given a chat another request made in between, titles it all the same', async () => {
      mockGetConversation.mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ type: 'page', contextId: 'page-1', id: CONV_ID, userId: 'user-1', isShared: false, isActive: true });
      mockCreateConversation.mockResolvedValueOnce('exists');

      await POST(makeRequest({ conversationId: CONV_ID }));

      expect(mockAutoTitleConversation).toHaveBeenCalledWith(CONV_ID, 'test content');
    });

    // Codex review finding on PR #2284: a file/image-only first message extracts as ''
    // (extractMessageContent has no text part to read). autoTitleConversation only fills
    // rows where title IS NULL, so persisting '' would permanently block a later textual
    // message from ever titling the conversation — the route must skip the write instead.
    it('given a session conversation and empty extracted content (e.g. a file-only message), does NOT call autoTitleConversation', async () => {
      mockGetConversation.mockResolvedValueOnce({ type: 'page', contextId: 'page-1', id: CONV_ID, userId: 'user-1', isShared: false });
      vi.mocked(extractMessageContent).mockReturnValueOnce('');

      await POST(makeRequest({ conversationId: CONV_ID }));

      expect(mockAutoTitleConversation).not.toHaveBeenCalled();
    });
  });

  describe('solo /help short-circuit', () => {
    const HELP_CHIP = '/[help](builtin:help:command)';

    it('answers via respondWithHelpAnswer and skips the credit gate entirely', async () => {
      mockGetConversation.mockResolvedValueOnce({ type: 'page', contextId: 'page-1', id: CONV_ID, userId: 'user-1', isShared: false });
      vi.mocked(extractMessageContent).mockReturnValueOnce(HELP_CHIP);

      const response = await POST(makeRequest({ conversationId: CONV_ID }));

      expect(response).toBe(await mockRespondWithHelpAnswer.mock.results[0].value);
      expect(mockCanConsumeAI).not.toHaveBeenCalled();
      expect(mockRespondWithHelpAnswer).toHaveBeenCalledWith(
        expect.objectContaining({ sender: expect.objectContaining({ userId: 'user-1' }), driveId: 'drive-1' })
      );
    });

    it('/help combined with other text is NOT a solo request — the credit gate and normal flow still run', async () => {
      mockGetConversation.mockResolvedValueOnce({ type: 'page', contextId: 'page-1', id: CONV_ID, userId: 'user-1', isShared: false });
      vi.mocked(extractMessageContent).mockReturnValueOnce(`${HELP_CHIP} how do I use spreadsheets`);

      await POST(makeRequest({ conversationId: CONV_ID }));

      expect(mockRespondWithHelpAnswer).not.toHaveBeenCalled();
      expect(mockCanConsumeAI).toHaveBeenCalled();
    });

    it('still takes over any in-flight generation on the conversation before answering', async () => {
      mockGetConversation.mockResolvedValueOnce({ type: 'page', contextId: 'page-1', id: CONV_ID, userId: 'user-1', isShared: false });
      vi.mocked(extractMessageContent).mockReturnValueOnce(HELP_CHIP);

      await POST(makeRequest({ conversationId: CONV_ID }));

      expect(mockTakeOverConversationStreams).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: CONV_ID, channelId: 'page-1' })
      );
    });

    it('broadcasts the user message when the conversation is shared, not when private', async () => {
      mockGetConversation.mockResolvedValueOnce({ type: 'page', contextId: 'page-1', id: CONV_ID, userId: 'user-1', isShared: true });
      vi.mocked(extractMessageContent).mockReturnValueOnce(HELP_CHIP);
      await POST(makeRequest({ conversationId: CONV_ID }));
      expect(mockBroadcastChatUserMessage).toHaveBeenCalledTimes(1);

      mockBroadcastChatUserMessage.mockClear();
      mockGetConversation.mockResolvedValueOnce({ type: 'page', contextId: 'page-1', id: CONV_ID, userId: 'user-1', isShared: false });
      vi.mocked(extractMessageContent).mockReturnValueOnce(HELP_CHIP);
      await POST(makeRequest({ conversationId: CONV_ID }));
      expect(mockBroadcastChatUserMessage).not.toHaveBeenCalled();
    });

    it('the injected persist closure writes an assistant message via saveMessageToDatabase with userId null', async () => {
      mockGetConversation.mockResolvedValueOnce({ type: 'page', contextId: 'page-1', id: CONV_ID, userId: 'user-1', isShared: false });
      vi.mocked(extractMessageContent).mockReturnValueOnce(HELP_CHIP);

      await POST(makeRequest({ conversationId: CONV_ID }));

      const { persist } = mockRespondWithHelpAnswer.mock.calls[0][0];
      mockSaveMessageToDatabase.mockClear();
      await persist({ content: 'help text', toolCalls: undefined, toolResults: undefined, uiMessage: {} }, 'help-msg-1');

      expect(mockSaveMessageToDatabase).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: 'help-msg-1',
          pageId: 'page-1',
          conversationId: CONV_ID,
          userId: null,
          role: 'assistant',
          status: 'complete',
          content: 'help text',
        })
      );
    });

    it('the injected persist closure skips the write when the conversation went inactive in the gap', async () => {
      mockGetConversation.mockResolvedValueOnce({ type: 'page', contextId: 'page-1', id: CONV_ID, userId: 'user-1', isShared: false });
      vi.mocked(extractMessageContent).mockReturnValueOnce(HELP_CHIP);

      await POST(makeRequest({ conversationId: CONV_ID }));

      const { persist } = mockRespondWithHelpAnswer.mock.calls[0][0];
      mockSaveMessageToDatabase.mockClear();
      // Simulate a History-delete landing between the user's /help save (already
      // committed above, while the conversation was still active) and this
      // terminal write — the same race saveTerminalAssistantMessage guards
      // against for every other assistant write.
      mockConversationActiveAtLockTime.current = false;
      await persist({ content: 'help text', toolCalls: undefined, toolResults: undefined, uiMessage: {} }, 'help-msg-1');

      expect(mockSaveMessageToDatabase).not.toHaveBeenCalled();
    });
  });

  // PR #2097, Codex P2 finding: the route has THREE writes that can flip the assistant
  // placeholder out of 'streaming' (execute-end, onFinish, and the outer-catch cleanup), but
  // only onFinish carried mentionNotify. execute-end's own docblock says "when onFinish never
  // runs, this write stands as the sole record" — in that documented gap the @mention
  // notification was permanently lost, and materialize-interrupted-stream's CAS-gated notify
  // (which assumes "the route flipped it ⇒ the route notified") could never recover it.
  // Contract: whichever terminal write lands FIRST carries the mention gate, exactly once per
  // request.
  describe('mention notification exactly-once across terminal writes', () => {
    const sharedConversation = () => {
      mockGetConversation.mockResolvedValueOnce({
        type: 'page', contextId: 'page-1',
        id: CONV_ID, userId: 'user-1', isShared: true,
      });
    };

    const assistantSaves = () =>
      mockSaveMessageToDatabase.mock.calls.filter((c: { role?: string }[]) => c[0]?.role === 'assistant');

    it('given onFinish never runs (its documented failure mode), the execute-end save carries mentionNotify', async () => {
      sharedConversation();

      await POST(makeRequest({ conversationId: CONV_ID }));
      await captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() });

      const saves = assistantSaves();
      expect(saves.length).toBeGreaterThan(0);
      expect(saves[0][0].mentionNotify).toEqual({
        driveId: 'drive-1',
        triggeredByUserId: 'user-1',
        mentionerName: 'Test Page',
      });
    });

    it('given both execute-end and onFinish run, exactly ONE assistant save carries mentionNotify', async () => {
      sharedConversation();

      await POST(makeRequest({ conversationId: CONV_ID }));
      await captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() });
      await captured.createUIMessageStreamOptions.onFinish?.({ responseMessage: mockResponseMessage });

      const withNotify = assistantSaves().filter((c) => c[0]?.mentionNotify !== undefined);
      expect(withNotify).toHaveLength(1);
    });

    it('given the execute-end save rejects, the onFinish save still carries mentionNotify (the flag only latches on success)', async () => {
      sharedConversation();
      let failedOnce = false;
      mockSaveMessageToDatabase.mockImplementation(async (args: { role?: string }) => {
        if (args.role === 'assistant' && !failedOnce) {
          failedOnce = true;
          throw new Error('execute-end persist down');
        }
      });

      await POST(makeRequest({ conversationId: CONV_ID }));
      await captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() });
      await captured.createUIMessageStreamOptions.onFinish?.({ responseMessage: mockResponseMessage });

      const saves = assistantSaves();
      expect(saves).toHaveLength(2);
      expect(saves[1][0].mentionNotify).toBeDefined();
    });

    it('given a private conversation, NO terminal write carries mentionNotify', async () => {
      mockGetConversation.mockResolvedValueOnce({
        type: 'page', contextId: 'page-1',
        id: CONV_ID, userId: 'user-1', isShared: false,
      });

      await POST(makeRequest({ conversationId: CONV_ID }));
      await captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() });
      await captured.createUIMessageStreamOptions.onFinish?.({ responseMessage: mockResponseMessage });

      const withNotify = assistantSaves().filter((c) => c[0]?.mentionNotify !== undefined);
      expect(withNotify).toHaveLength(0);
    });

    it('given the outer-catch cleanup is the only terminal write (createUIMessageStream threw), it carries mentionNotify', async () => {
      sharedConversation();
      const { createUIMessageStream } = await import('ai');
      vi.mocked(createUIMessageStream).mockImplementationOnce(() => {
        throw new Error('stream creation failed');
      });

      await POST(makeRequest({ conversationId: CONV_ID }));

      const saves = assistantSaves();
      expect(saves.length).toBeGreaterThan(0);
      expect(saves[0][0]).toMatchObject({ status: 'interrupted' });
      expect(saves[0][0].mentionNotify).toEqual({
        driveId: 'drive-1',
        triggeredByUserId: 'user-1',
        mentionerName: 'Test Page',
      });
    });

    it('given the outer-catch cleanup fires for a private conversation, it does NOT carry mentionNotify', async () => {
      mockGetConversation.mockResolvedValueOnce({
        type: 'page', contextId: 'page-1',
        id: CONV_ID, userId: 'user-1', isShared: false,
      });
      const { createUIMessageStream } = await import('ai');
      vi.mocked(createUIMessageStream).mockImplementationOnce(() => {
        throw new Error('stream creation failed');
      });

      await POST(makeRequest({ conversationId: CONV_ID }));

      const saves = assistantSaves();
      expect(saves.length).toBeGreaterThan(0);
      expect(saves[0][0].mentionNotify).toBeUndefined();
    });
  });

  // DELETED with the chunkToPart projection: the "chunk forwarding" block (text-delta,
  // tool-call, tool-result, tool-error each asserted to arrive at lifecycle.pushPart as a
  // rendered part).
  //
  // There is no forwarding left to assert. The pump captures the SDK's own UIMessageChunks
  // verbatim and the reduction to parts happens in one place, so what those four cases really
  // pinned — that a chunk becomes the right part — is now foldChunksToParts.test.ts's job, and
  // it is pinned there against the SDK's own reducer rather than against a hand-written table.
  // Not ported: keeping them would test a mock of a mechanism that no longer exists.

  describe('execute-end durable persistence', () => {
    it('given buffered parts exist, should persist the assistant message before lifecycle.finish()', async () => {
      mockCreateStreamLifecycle.mockResolvedValueOnce({
        channel: makeFakeChannel(),
        finish: mockLifecycleFinish,
        getParts: vi.fn().mockResolvedValue([{ type: 'text', text: 'server reply' }]),
      });

      await POST(makeRequest());
      await captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() });

      const saveCalls = mockSaveMessageToDatabase.mock.calls;
      const assistantSave = saveCalls.find((c: { role?: string }[]) => c[0]?.role === 'assistant');
      expect(assistantSave).toBeDefined();
      expect(assistantSave?.[0]).toMatchObject({
        messageId: 'test-message-id',
        pageId: 'page-1',
        conversationId: CONV_ID,
        userId: null,
        role: 'assistant',
      });
    });

    // round 10 review finding — chatgpt-codex-connector on PR #2299: a
    // brand-new conversation's eager createConversation() call is tolerated
    // best-effort (see that call site) — if it fails, NO row exists in
    // `conversations` at all, distinct from a row that exists and was
    // explicitly deactivated. saveTerminalAssistantMessage's own atomic
    // re-check must not treat the two the same, or the assistant's reply
    // silently vanishes (streamed to the user, gone on refresh) while their
    // own message — saved via the unguarded new-conversation path — sticks.
    it('given no conversations row exists at execute-end time (brand-new conversation, failed eager create), should still persist the assistant reply', async () => {
      mockGetConversation.mockResolvedValue(null); // brand-new — no existing row
      mockConversationRowExistsAtLockTime.current = false;
      mockCreateStreamLifecycle.mockResolvedValueOnce({
        channel: makeFakeChannel(),
        finish: mockLifecycleFinish,
        getParts: vi.fn().mockResolvedValue([{ type: 'text', text: 'server reply' }]),
      });

      await POST(makeRequest({ conversationId: CONV_ID }));
      await captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() });

      const saveCalls = mockSaveMessageToDatabase.mock.calls;
      const assistantSave = saveCalls.find((c: { role?: string }[]) => c[0]?.role === 'assistant');
      expect(assistantSave).toBeDefined();
    });

    // CodeRabbit review: this used to be a "should NOT persist" test — but skipping the
    // execute-end write whenever bufferedParts is empty and the run wasn't aborted left an
    // exhausted-with-no-content run (a sustained provider outage, say) stuck at 'streaming'
    // forever, since onFinish's own `if (responseMessage)` guard also skips it. execute-end
    // now always terminalizes the row.
    it('given buffered parts are empty and the run was not aborted, should still persist as complete (not leave the row stuck at streaming)', async () => {
      // beforeEach already mocks getBufferedParts to return [] — no override needed
      await POST(makeRequest());
      await captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() });

      const saveCalls = mockSaveMessageToDatabase.mock.calls;
      const assistantSave = saveCalls.find((c: { role?: string }[]) => c[0]?.role === 'assistant');
      expect(assistantSave?.[0]).toMatchObject({ status: 'complete', messageId: 'test-message-id' });
    });

    // Server Stream Durability epic PR 2 — Codex review: a run the user stopped must persist as
    // 'interrupted', not 'complete' (its content, even if non-empty, was cut short). And the
    // write must happen even with ZERO buffered parts when aborted — otherwise a stream stopped
    // before any token arrives leaves its placeholder stuck at 'streaming' forever.
    it('given the run was aborted with buffered content, should persist with status interrupted', async () => {
      vi.mocked(createStreamAbortController).mockReturnValueOnce({ streamId: 'stream_123', signal: abortedSignal(), controller: new AbortController() });
      mockCreateStreamLifecycle.mockResolvedValueOnce({
        channel: makeFakeChannel(),
        finish: mockLifecycleFinish,
        getParts: vi.fn().mockResolvedValue([{ type: 'text', text: 'partial reply' }]),
      });

      await POST(makeRequest());
      await captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() });

      const saveCalls = mockSaveMessageToDatabase.mock.calls;
      const assistantSave = saveCalls.find((c: { role?: string }[]) => c[0]?.role === 'assistant');
      expect(assistantSave?.[0]).toMatchObject({ status: 'interrupted' });
    });

    it('given the run was aborted with ZERO buffered parts, should still persist an interrupted placeholder', async () => {
      vi.mocked(createStreamAbortController).mockReturnValueOnce({ streamId: 'stream_123', signal: abortedSignal(), controller: new AbortController() });
      // beforeEach already mocks getBufferedParts to return []

      await POST(makeRequest());
      await captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() });

      const saveCalls = mockSaveMessageToDatabase.mock.calls;
      const assistantSave = saveCalls.find((c: { role?: string }[]) => c[0]?.role === 'assistant');
      expect(assistantSave).toBeDefined();
      expect(assistantSave?.[0]).toMatchObject({ status: 'interrupted', messageId: 'test-message-id' });
    });

    it('given a normal (non-aborted) run with buffered content, should persist with status complete', async () => {
      mockCreateStreamLifecycle.mockResolvedValueOnce({
        channel: makeFakeChannel(),
        finish: mockLifecycleFinish,
        getParts: vi.fn().mockResolvedValue([{ type: 'text', text: 'server reply' }]),
      });

      await POST(makeRequest());
      await captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() });

      const saveCalls = mockSaveMessageToDatabase.mock.calls;
      const assistantSave = saveCalls.find((c: { role?: string }[]) => c[0]?.role === 'assistant');
      expect(assistantSave?.[0]).toMatchObject({ status: 'complete' });
    });

    it('given saveMessageToDatabase rejects from the execute path, should not propagate the error', async () => {
      mockCreateStreamLifecycle.mockResolvedValueOnce({
        channel: makeFakeChannel(),
        finish: mockLifecycleFinish,
        getParts: vi.fn().mockResolvedValue([{ type: 'text', text: 'will fail' }]),
      });

      await POST(makeRequest());
      // User message save has already run; next call is the execute-end assistant persist
      mockSaveMessageToDatabase.mockRejectedValueOnce(new Error('db down'));

      await expect(
        captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() }),
      ).resolves.toBeUndefined();
    });
  });

  describe('finish forwarding', () => {
    it('given onFinish runs, should call lifecycle.finish(false)', async () => {
      await POST(makeRequest());
      await captured.createUIMessageStreamOptions.onFinish?.({ responseMessage: mockResponseMessage });

      expect(mockLifecycleFinish).toHaveBeenCalledWith(false);
    });

    it('given onAbort fires, should call lifecycle.finish(true)', async () => {
      vi.mocked(createStreamAbortController).mockReturnValueOnce({ streamId: 'stream_123', signal: abortedSignal(), controller: new AbortController() });
      await POST(makeRequest());
      await captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() });
      // Only onAbort's own call counts: the end of execute finishes an aborted run too.
      mockLifecycleFinish.mockClear();

      captured.streamTextOptions.onAbort?.();

      expect(mockLifecycleFinish).toHaveBeenCalledWith(true);
    });

    // #3317: the retry shell aborts a stalled closing call itself. Nobody stopped that turn.
    it('given onAbort fires with no user or credit abort, should not finish the turn as aborted', async () => {
      await POST(makeRequest());
      await captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() });

      captured.streamTextOptions.onAbort?.();

      expect(mockLifecycleFinish).not.toHaveBeenCalledWith(true);
    });

    // Server Stream Durability epic PR 2 — Codex review: onFinish's OWN persist (the "refine
    // with the richer SDK responseMessage" write) must also respect abort state — otherwise it
    // would clobber the execute-end block's correct 'interrupted' status back to 'complete'.
    it('given the run was aborted, onFinish should persist with status interrupted even with a responseMessage', async () => {
      vi.mocked(createStreamAbortController).mockReturnValueOnce({ streamId: 'stream_123', signal: abortedSignal(), controller: new AbortController() });

      await POST(makeRequest());
      await captured.createUIMessageStreamOptions.onFinish?.({ responseMessage: mockResponseMessage });

      const saveCalls = mockSaveMessageToDatabase.mock.calls;
      const assistantSave = saveCalls.find((c: { role?: string }[]) => c[0]?.role === 'assistant');
      expect(assistantSave?.[0]).toMatchObject({ status: 'interrupted' });
    });

    it('given a normal (non-aborted) run, onFinish should persist with status complete', async () => {
      await POST(makeRequest());
      await captured.createUIMessageStreamOptions.onFinish?.({ responseMessage: mockResponseMessage });

      const saveCalls = mockSaveMessageToDatabase.mock.calls;
      const assistantSave = saveCalls.find((c: { role?: string }[]) => c[0]?.role === 'assistant');
      expect(assistantSave?.[0]).toMatchObject({ status: 'complete' });
    });

    it('given createUIMessageStream throws, should call lifecycle.finish(true)', async () => {
      const { createUIMessageStream } = await import('ai');
      vi.mocked(createUIMessageStream).mockImplementationOnce(() => {
        throw new Error('stream creation failed');
      });

      await POST(makeRequest());

      expect(mockLifecycleFinish).toHaveBeenCalledWith(true);
    });

    // Server Stream Durability epic PR 2 — Codex review, extended: if createUIMessageStream
    // itself throws, neither execute-end nor onFinish ever ran — without a last-resort write
    // here, the placeholder inserted before this point would be stuck at 'streaming' forever.
    it('given createUIMessageStream throws, should terminalize the placeholder as interrupted', async () => {
      const { createUIMessageStream } = await import('ai');
      vi.mocked(createUIMessageStream).mockImplementationOnce(() => {
        throw new Error('stream creation failed');
      });

      await POST(makeRequest());

      const saveCalls = mockSaveMessageToDatabase.mock.calls;
      const assistantSave = saveCalls.find((c: { role?: string }[]) => c[0]?.role === 'assistant');
      expect(assistantSave?.[0]).toMatchObject({ status: 'interrupted', messageId: 'test-message-id' });
    });

    // Regression guard: getBufferedParts() MUST be read before lifecycle.finish() is called —
    // finish() deletes the multicast registry entry backing it, so reading it afterward always
    // sees an empty buffer. This mock reproduces that real ordering dependency (getBufferedParts
    // returns [] once mockLifecycleFinish has been called), so a regression that swaps the two
    // calls back would silently drop real partial content and this test would catch it.
    it('given createUIMessageStream throws with real buffered content, should preserve that content (not lose it to finish() clearing the buffer)', async () => {
      const bufferedParts = [{ type: 'text', text: 'partial reply before the crash' }];
      let finished = false;
      mockLifecycleFinish.mockImplementationOnce(() => { finished = true; });
      mockCreateStreamLifecycle.mockResolvedValueOnce({
        channel: makeFakeChannel(),
        finish: mockLifecycleFinish,
        getParts: vi.fn(async () => (finished ? [] : bufferedParts)),
      });
      const { createUIMessageStream } = await import('ai');
      vi.mocked(createUIMessageStream).mockImplementationOnce(() => {
        throw new Error('stream creation failed');
      });

      await POST(makeRequest());

      const saveCalls = mockSaveMessageToDatabase.mock.calls;
      const assistantSave = saveCalls.find((c: { role?: string }[]) => c[0]?.role === 'assistant');
      // extractMessageContent is fixture-mocked (always 'test content'), so assert on the
      // synthesized uiMessage's parts instead — synthesizeAssistantMessage is NOT mocked and
      // reflects exactly what buildAssistantPersistencePayload was called with.
      expect(assistantSave?.[0]).toMatchObject({ status: 'interrupted' });
      expect((assistantSave?.[0] as { uiMessage?: { parts?: unknown[] } })?.uiMessage?.parts).toEqual(bufferedParts);
    });

    it('given the outer route handler errors after lifecycle init, should call lifecycle.finish(true)', async () => {
      const { createUIMessageStream } = await import('ai');
      vi.mocked(createUIMessageStream).mockImplementationOnce(() => {
        throw new Error('outer boom');
      });

      await POST(makeRequest());

      const calls = mockLifecycleFinish.mock.calls.filter(([aborted]) => aborted === true);
      expect(calls.length).toBeGreaterThan(0);
    });

    it('given an error throws after lifecycle creation, should call lifecycle.finish(true) from the outer catch', async () => {
      const { createUIMessageStream } = await import('ai');
      vi.mocked(createUIMessageStream).mockImplementationOnce(() => {
        throw new Error('post-lifecycle boom');
      });

      await POST(makeRequest());

      const aborted = mockLifecycleFinish.mock.calls.filter(([flag]) => flag === true);
      expect(aborted.length).toBeGreaterThan(0);
    });

    // Server Stream Durability epic PR 2 — self-review: the AI SDK always calls onFinish with a
    // non-null responseMessage (an empty shell), even when execute() returned immediately without
    // writing anything. For a pre-aborted stream the placeholder INSERT is deliberately skipped —
    // without this guard, onFinish's upsert would INSERT a phantom empty 'interrupted' row for a
    // request that never reached the model.
    it('given the stream was pre-aborted, onFinish should NOT persist a phantom row (no placeholder was ever inserted)', async () => {
      // preAborted's own handling calls abortController.abort() — needs a real controller,
      // unlike the file's bare-signal default (see "given the run was aborted" above).
      vi.mocked(createStreamAbortController).mockReturnValueOnce({ streamId: 'stream_123', signal: abortedSignal(), controller: new AbortController() });
      mockCreateStreamLifecycle.mockResolvedValueOnce({
        channel: makeFakeChannel(),
        finish: mockLifecycleFinish,
        getParts: vi.fn().mockResolvedValue([]),
        preAborted: true,
      });

      await POST(makeRequest());
      await captured.createUIMessageStreamOptions.onFinish?.({ responseMessage: { id: 'test-message-id', role: 'assistant', parts: [] } });
      await captured.createUIMessageStreamOptions.onFinish?.({ responseMessage: { id: 'test-message-id', role: 'assistant', parts: [] } });

      const assistantSave = mockSaveMessageToDatabase.mock.calls.find((c: { role?: string }[]) => c[0]?.role === 'assistant');
      expect(assistantSave).toBeUndefined();
    });

    // Server Stream Durability epic PR 2 — self-review: the outer-catch cleanup must not fire
    // when `lifecycle` was never assigned (an exception inside startGenerationExclusive's
    // callback, before the placeholder INSERT ever ran) — otherwise it fabricates a phantom
    // 'interrupted' row for a request that never started generating.
    it('given the pre-generation setup throws before lifecycle is created, should NOT persist a phantom row', async () => {
      // Persistent (not -Once) so this stays a valid regression test regardless: a `run`
      // failure now propagates once and is never retried unlocked (see
      // start-generation-exclusive.ts's guardedRun/runThrew — the double-generation/
      // double-billing fix), so takeOverConversationStreams below is asserted to run exactly
      // once. If that guard ever regresses, a persistent rejection means the retried call
      // would ALSO fail loudly here rather than silently succeeding and masking the bug.
      mockTakeOverConversationStreams.mockRejectedValue(new Error('takeover boom'));

      await POST(makeRequest());

      expect(mockTakeOverConversationStreams).toHaveBeenCalledTimes(1);
      expect(mockCreateStreamLifecycle).not.toHaveBeenCalled();
      const assistantSave = mockSaveMessageToDatabase.mock.calls.find((c: { role?: string }[]) => c[0]?.role === 'assistant');
      expect(assistantSave).toBeUndefined();
    });

    it('WAL-5 (partial) given a gated turn that fails after the gate, settles on the wallet its hold was placed on', async () => {
      mockCanConsumeAI.mockResolvedValueOnce({ allowed: true, holdId: 'hold-err', walletId: 'wallet-drive' });
      mockTakeOverConversationStreams.mockRejectedValue(new Error('takeover boom'));

      await POST(makeRequest());

      const calls = vi.mocked(AIMonitoring.trackUsage).mock.calls;
      expect(calls).toHaveLength(1);
      expect({ success: calls[0][0].success, holdId: calls[0][0].holdId, walletId: calls[0][0].walletId })
        .toEqual({ success: false, holdId: 'hold-err', walletId: 'wallet-drive' });
    });
  });

  describe('credit gate and key of a turn', () => {
    const finishTurn = async (responseMessage: unknown = mockResponseMessage) => {
      await captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() });
      await captured.createUIMessageStreamOptions.onFinish?.({ responseMessage });
    };
    const settled = () => vi.mocked(AIMonitoring.trackUsage).mock.calls
      .map(([{ holdId, walletId, keySource }]) => ({ holdId, walletId, keySource }));

    it('given the credit gate refuses, should create no conversation, mark none and save no message', async () => {
      mockCanConsumeAI.mockResolvedValueOnce({ allowed: false, reason: 'out_of_credits' });

      expect((await POST(makeRequest())).status).toBe(402);

      expect(mockCreateConversation).not.toHaveBeenCalled();
      expect(markManagedConversation).not.toHaveBeenCalled();
      expect(mockSaveMessageToDatabase).not.toHaveBeenCalled();
      expect(createAIProvider).not.toHaveBeenCalled();
    });

    it("given the person's own key, should never ask the credit gate and settle without a hold", async () => {
      vi.mocked(resolveModelKeySource).mockResolvedValue({ source: 'user_key' });

      expect((await POST(makeRequest())).status).toBe(200);
      await finishTurn();

      expect(mockCanConsumeAI).not.toHaveBeenCalled();
      expect(markManagedConversation).not.toHaveBeenCalled();
      expect(vi.mocked(createAIProvider).mock.calls.at(-1)?.[2]?.keySource).toMatchObject({ source: 'user_key' });
      expect(settled()).toEqual([{ holdId: undefined, walletId: undefined, keySource: 'user_key' }]);
    });

    it('given a managed turn, should mark its conversation before saving the message', async () => {
      await POST(makeRequest());

      expect(vi.mocked(markManagedConversation).mock.calls).toEqual([[CONV_ID]]);
      expect(mockSaveMessageToDatabase).toHaveBeenCalled();
      expect(vi.mocked(markManagedConversation).mock.invocationCallOrder[0])
        .toBeLessThan(mockSaveMessageToDatabase.mock.invocationCallOrder[0]);
    });

    it('given the mark cannot be written, should stop before saving anything or running a model', async () => {
      vi.mocked(markManagedConversation).mockRejectedValueOnce(new Error('db down'));

      expect((await POST(makeRequest())).status).toBe(500);

      expect(mockSaveMessageToDatabase).not.toHaveBeenCalled();
      expect(createAIProvider).not.toHaveBeenCalled();
      expect(streamText).not.toHaveBeenCalled();
    });

    describe('settling the hold', () => {
      // AbortSignal.any is missing under jsdom on Node 20; a turn with a hold combines its signals with it.
      const signals = AbortSignal as unknown as { any?: (all: AbortSignal[]) => AbortSignal };
      const signalAny = signals.any;
      beforeEach(() => {
        signals.any = (all) => all.find((signal) => signal.aborted) ?? all[0];
        mockCanConsumeAI.mockResolvedValueOnce({ allowed: true, reason: 'ok', holdId: 'hold-1', walletId: 'wallet-1' });
      });
      afterEach(() => {
        signals.any = signalAny;
        mockSaveMessageToDatabase.mockResolvedValue(undefined);
      });

      it('given every save of the reply throws, should still settle it once', async () => {
        await POST(makeRequest());
        mockSaveMessageToDatabase.mockClear();
        mockSaveMessageToDatabase.mockRejectedValue(new Error('db down'));
        await finishTurn();

        expect(mockSaveMessageToDatabase).toHaveBeenCalledTimes(2);
        expect(settled()).toEqual([{ holdId: 'hold-1', walletId: 'wallet-1', keySource: 'managed' }]);
      });

      it('given no reply message is produced, should still settle it once', async () => {
        await POST(makeRequest());
        await finishTurn(null);

        expect(settled()).toEqual([{ holdId: 'hold-1', walletId: 'wallet-1', keySource: 'managed' }]);
      });
    });
  });

  // A Stop (or the credit ceiling) aborting the step that is still streaming. ai@6 then
  // rejects `steps` and `totalUsage` for a single-step turn, which used to settle at $0.
  describe('billing a turn aborted mid-step', () => {
    const streamAbortedMidStep = () => {
      vi.mocked(streamText).mockImplementationOnce(((options: MockStreamTextOptions) => {
        captured.streamTextOptions = options;
        const aborted = Promise.reject(new DOMException('This operation was aborted', 'AbortError'));
        aborted.catch(() => {});
        return {
          toUIMessageStream: () => (async function* () {})(),
          totalUsage: aborted,
          steps: aborted,
          finishReason: aborted,
          response: aborted,
        };
      }) as unknown as typeof streamText);
      vi.mocked(pipeUIMessageStreamStrippingStart).mockImplementationOnce(async (_result, _writer, options) => {
        const chunks: UIMessageChunk[] = [
          { type: 'start-step' },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'o'.repeat(200) },
        ];
        for (const chunk of chunks) options?.onChunk?.(chunk);
        options?.onContent?.();
      });
    };

    it('given a Stop during the only step, settles the hold ONCE and bills the prompt plus the streamed output', async () => {
      // Node 20's AbortSignal.any is missing under jsdom; the gated route combines signals with it.
      const signalAny = (AbortSignal as { any?: unknown }).any;
      (AbortSignal as unknown as { any: (signals: AbortSignal[]) => AbortSignal }).any = (signals) =>
        signals.find((s) => s.aborted) ?? signals[0];
      try {
        mockCanConsumeAI.mockResolvedValueOnce({
          allowed: true,
          holdId: 'hold-1',
          walletId: 'wallet-drive',
          balanceSnapshot: { netSpendableCents: 1000 },
        });
        vi.mocked(createAIProvider).mockResolvedValueOnce({
          model: {},
          modelName: 'anthropic/claude-sonnet-5',
          provider: 'openrouter',
        } as unknown as Awaited<ReturnType<typeof createAIProvider>>);
        vi.mocked(createStreamAbortController).mockReturnValueOnce({ streamId: 'stream_123', signal: abortedSignal(), controller: new AbortController() });
        streamAbortedMidStep();

        await POST(makeRequest());
        await captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() });
        await captured.createUIMessageStreamOptions.onFinish?.({ responseMessage: mockResponseMessage });
      } finally {
        (AbortSignal as { any?: unknown }).any = signalAny;
      }

      const calls = vi.mocked(AIMonitoring.trackUsage).mock.calls;
      expect(calls).toHaveLength(1);
      const settled = calls[0][0];
      expect(settled.holdId).toBe('hold-1');
      // WAL-5: the interrupted turn settles on the wallet its hold was placed on.
      expect(settled.walletId).toBe('wallet-drive');
      // 50 output tokens were streamed (200 chars); the prompt is estimated, never zero.
      expect(settled.outputTokens).toBe(50);
      expect(settled.inputTokens).toBeGreaterThan(0);
      expect(settled.providerCostDollars).toBeGreaterThan(0);
      // Never above the 3-cent hold (at the 1.5x markup).
      expect(settled.providerCostDollars).toBeLessThanOrEqual(0.03 / 1.5);
      expect(settled.metadata).toMatchObject({ abortedStep: { outputTokens: 50, capped: false } });
    });
  });
  describe('turn timing marks', () => {
    it('persists the preflight marks on the usage row, in the order the steps complete', async () => {
      await POST(makeRequest());
      await captured.createUIMessageStreamOptions.execute?.({ write: vi.fn() });
      await captured.createUIMessageStreamOptions.onFinish?.({ responseMessage: mockResponseMessage });

      const calls = vi.mocked(AIMonitoring.trackUsage).mock.calls;
      expect(calls).toHaveLength(1);
      const timing = (calls[0][0].metadata as { timing?: { marks: Record<string, number> } }).timing;
      expect(timing).toBeDefined();
      const names = Object.keys(timing!.marks);
      const inOrder = [
        'location_resolved',
        'mcp_scope_checked',
        'view_permission_checked',
        'permissions',
        'page_row_loaded',
        'page_loaded',
        'conversation_authorized',
        'user_loaded',
        'credit_gate',
        'conversation_ensured',
        'user_message_persisted',
        'message_saved',
        'subscription_module_loaded',
        'provider_ready',
        'provider_settings_updated',
        'sandbox_eligibility',
        'command_catalog_loaded',
        'integrations_import',
        'integrations_ready',
        'tools_ready',
        'personalization',
        'home_drive_resolved',
        'active_plan_loaded',
        'system_prompt',
        'ask_user_synced',
        'history_loaded',
        'history_converted',
        'history_compacted',
        'history_prepared',
        'display_name_ready',
        'generation_started',
      ].filter((name) => names.includes(name));
      // Steps that ran in this fixture must appear in completion order; conditional steps
      // (sandbox, command catalog) may be absent, but never out of place.
      expect(names.filter((name) => inOrder.includes(name))).toEqual(inOrder);
      for (const required of ['permissions', 'page_loaded', 'credit_gate', 'message_saved', 'provider_ready', 'tools_ready', 'system_prompt', 'history_prepared', 'generation_started']) {
        expect(names).toContain(required);
      }
    });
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
