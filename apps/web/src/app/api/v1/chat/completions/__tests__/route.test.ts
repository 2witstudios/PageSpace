// @vitest-environment node
// These are API route-handler tests with no DOM needs. The default jsdom env
// makes AbortController/AbortSignal jsdom globals while Request stays Node's
// undici, so on Node >=24 `new Request(url, { signal })` throws because the
// jsdom AbortSignal fails undici's `instanceof AbortSignal` check. Running this
// file under the node env keeps both on the same (undici) implementation.
import { readSpendFallbackHeaders } from '@pagespace/lib/billing/spend-fallback';
import { describe, test, beforeEach, vi } from 'vitest';
import { assert } from '@/test/riteway';

// The scope check for a page's chats; its own tests cover the built-in Imago rule.
vi.mock('@/lib/auth/chat-page-scope', async () => {
  const { checkMCPPageScope } = await import('@/lib/auth');
  return { checkChatPageScope: checkMCPPageScope, refuseImagoChat: vi.fn(async () => null) };
});
// --- module mocks (must be hoisted before imports) ---

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn((r: unknown) => r != null && typeof r === 'object' && 'error' in r),
  isMCPAuthResult: vi.fn((r: unknown) => (r as { tokenType?: string })?.tokenType === 'mcp'),
  checkMCPPageScope: vi.fn().mockResolvedValue(null),
  getAllowedDriveIds: vi.fn(() => []),
  isScopedMCPAuth: vi.fn(() => false),
  canPrincipalViewPage: vi.fn().mockResolvedValue(true),
  canPrincipalEditPage: vi.fn().mockResolvedValue(true),
  // SPEND-7: the caller is a member of drive-a (their session) and of no other drive named here.
  isPrincipalDriveMember: vi.fn(async (_auth: unknown, driveId: string) => driveId === 'drive-a'),
}));

vi.mock('@pagespace/db/db', () => ({
  db: {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([]),
        }),
      }),
    }),
    insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
    query: {
    },
  },
}));

vi.mock('@/lib/repositories/conversation-repository', () => ({
  conversationRepository: {
    getConversation: vi.fn().mockResolvedValue({
      id: 'conv-abc',
      userId: 'user-1',
      isActive: true,
      title: null,
      type: 'page',
      contextId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
    createConversation: vi.fn().mockResolvedValue(undefined),
    stampClientConversationPage: vi.fn().mockResolvedValue('stamped'),
  },
}));

vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((_col, val) => ({ __eq: val })),
  and: vi.fn((...args) => ({ __and: args })),
}));

vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'pages.id', type: 'pages.type' },
  drives: {},
}));

vi.mock('@pagespace/db/schema/auth', () => ({
  users: {},
}));

vi.mock('@pagespace/lib/utils/enums', () => ({
  PageType: { AI_CHAT: 'AI_CHAT', DOCUMENT: 'DOCUMENT' },
}));

vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
  canUserViewPage: vi.fn().mockResolvedValue(true),
  canUserEditPage: vi.fn().mockResolvedValue(true),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    ai: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  },
}));

vi.mock('@pagespace/lib/audit/audit-log', () => ({
  auditRequest: vi.fn(),
}));

vi.mock('@/lib/ai/core/provider-factory', () => ({
  createAIProvider: vi.fn().mockResolvedValue({ model: {}, provider: 'openai', modelName: 'openai/gpt-5.4-nano' }),
  isProviderError: vi.fn((r: unknown) => r != null && typeof r === 'object' && 'error' in r && 'status' in r),
}));
vi.mock('@/lib/ai/core/system-prompt', () => ({
  buildSystemPrompt: vi.fn().mockReturnValue('You are a helpful agent.'),
}));
vi.mock('@/lib/repositories/message-repository', () => ({
  messageRepository: {
    // Absorbed from `chat-message-repository` by the reader cutover (epic
    // "Agent-Session Single Source of Truth", Phase 4 / D6, PR 12) — one
    // module now serves both the history reads and the durable writes.
    getMessagesForPage: vi.fn().mockResolvedValue([]),
    getMessagesByConversationId: vi.fn().mockResolvedValue([]),
    updateMessageToolResults: vi.fn().mockResolvedValue(undefined),
    savePageMessage: vi.fn().mockResolvedValue({ saved: true, rev: 1 }),
  },
}));
vi.mock('@/lib/ai/core/message-utils', () => ({
  sanitizeMessagesForModel: vi.fn((msgs: unknown[]) => msgs),
  convertDbMessageToUIMessage: vi.fn((m: unknown) => {
    const msg = m as { id: string; role: string; content: string };
    return { id: msg.id, role: msg.role as 'user' | 'assistant', parts: [{ type: 'text' as const, text: msg.content || '' }] };
  }),
  extractMessageContent: vi.fn().mockReturnValue('Hello'),
  extractToolResults: vi.fn().mockReturnValue([]),
  screenFilePartsAgainstBlocklist: vi.fn(async (parts: unknown[]) => ({ parts, blockedHashes: [] })),
}));
const { lostSkillsNotice } = vi.hoisted(() => ({
  lostSkillsNotice: vi.fn(async (names: readonly string[]) => (names.length > 0 ? `LOST ${names.join()}` : '')),
}));
vi.mock('@/lib/ai/tools/skill-tools', () => ({ skillTools: {}, lostSkillsNotice }));
vi.mock('@/lib/ai/core/ai-tools', async () => {
  const { toModelOutputForReadPage } = await import('@/lib/ai/tools/read-page-vision-output');
  return {
    pageSpaceTools: {
      // Mirrors the real read_page tool's toModelOutput wiring (page-read-tools.ts)
      // so the cross-turn vision guard test below exercises the real mapper/guard.
      read_page: {
        name: 'read_page',
        toModelOutput: ({ output }: { output: unknown }) => toModelOutputForReadPage(output),
        execute: async () => ({}),
      },
    },
  };
});
vi.mock('@/lib/ai/core/tool-filtering', () => ({
  filterToolsForSandboxEnablement: vi.fn((tools: unknown) => tools),
  filterToolsForEphemeralWorkspace: vi.fn((tools: unknown) => tools),
  filterToolsForSandboxTier: vi.fn((tools: unknown) => tools),
  filterToolsForAgentAllowlist: vi.fn((tools: unknown) => tools),
  filterToolsForReadOnly: vi.fn((tools: unknown) => tools),
  filterToolsForMcpScope: vi.fn((tools: unknown) => tools),
  filterToolsForImageGen: vi.fn((tools: unknown) => tools),
}));
vi.mock('@/lib/ai/core/model-capabilities', () => ({
  getModelCapabilities: vi.fn().mockResolvedValue({}),
  hasVisionCapability: vi.fn().mockReturnValue(true),
  hasPdfInputCapability: vi.fn().mockReturnValue(false),
  getToolMediaCapabilities: vi.fn().mockReturnValue({ hasVision: true, hasPdfInput: false, hasToolResultMedia: true }),
}));

vi.mock('@/lib/upload/chat-attachment-access', () => ({
  mayUseStoredImages: vi.fn().mockResolvedValue(true),
  UNKNOWN_ATTACHMENT_ERROR: 'unknown image',
}));
vi.mock('@/lib/ai/core/validate-image-parts', () => ({
  hasFileParts: vi.fn().mockReturnValue(false),
  validateUserMessageFileParts: vi.fn().mockReturnValue({ valid: true, filePartCount: 0 }),
}));

vi.mock('@/lib/ai/tools/tool-exposure', () => ({
  applyToolExposureMode: vi.fn((tools: unknown) => ({ tools, toolDiscoveryPrompt: '' })),
}));

vi.mock('@/lib/ai/tools/finish-tool', () => ({
  finishTool: {},
  FINISH_TOOL_NAME: 'finish',
}));

vi.mock('@paralleldrive/cuid2', () => ({
  createId: vi.fn().mockReturnValue('test-id-123'),
}));

vi.mock('@pagespace/lib/monitoring/ai-monitoring', () => ({
  AIMonitoring: {
    trackUsage: vi.fn().mockResolvedValue(undefined),
  },
  extractOpenRouterCostDollars: vi.fn(() => undefined),
  extractOpenRouterGenerationIds: vi.fn(() => []),
}));

vi.mock('@pagespace/lib/billing/credit-gate', () => ({
  canConsumeAI: vi.fn().mockResolvedValue({ allowed: true, reason: 'unlimited' }),
  // WAL-8: the funder's tier; here the caller's own.
  resolveEntitlementTier: vi.fn(async (_userId: string, tier: string) => tier),
}));

vi.mock('@pagespace/lib/billing/credit-consume', () => ({
  releaseHold: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ai')>();
  return {
    ...actual,
    // The route settles billing after the stream drains, reading aiResult.totalUsage and
    // aiResult.steps, so the mock exposes those promises alongside the chunk stream.
    streamText: vi.fn().mockImplementation(() => ({
      totalUsage: Promise.resolve({ inputTokens: 10, outputTokens: 5 }),
      steps: Promise.resolve([]),
      toUIMessageStream: async function* () {
        yield { type: 'start' };
        yield { type: 'text-delta', id: 'text-1', delta: 'Hello' };
        yield { type: 'finish' };
      },
    })),
  };
});

// --- imports after mocks ---
import { NextResponse } from 'next/server';
import { streamText } from 'ai';
import { POST } from '../route';
import { ContentBlockedError } from '@pagespace/lib/content-safety/policy';
import { authenticateRequestWithOptions, checkMCPPageScope } from '@/lib/auth';
import { db } from '@pagespace/db/db';
import { canPrincipalViewPage, canPrincipalEditPage } from '@/lib/auth';
import { AIMonitoring } from '@pagespace/lib/monitoring/ai-monitoring';

import { sanitizeMessagesForModel, convertDbMessageToUIMessage, extractMessageContent, screenFilePartsAgainstBlocklist } from '@/lib/ai/core/message-utils';
import { messageRepository } from '@/lib/repositories/message-repository';
import type { UIMessage } from 'ai';
import { canConsumeAI } from '@pagespace/lib/billing/credit-gate';
import { releaseHold } from '@pagespace/lib/billing/credit-consume';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import { hasVisionCapability, getToolMediaCapabilities } from '@/lib/ai/core/model-capabilities';
import { hasFileParts, validateUserMessageFileParts } from '@/lib/ai/core/validate-image-parts';
import { mayUseStoredImages } from '@/lib/upload/chat-attachment-access';

const mcpAuth = {
  userId: 'user-1',
  tokenType: 'mcp' as const,
  tokenId: 'token-1',
  allowedDriveIds: [],
  role: 'user' as const,
  tokenVersion: 1,
  adminRoleVersion: 0,
};

const agentPage = {
  id: 'page-123',
  type: 'AI_CHAT',
  title: 'Test Agent',
  driveId: 'drive-abc',
  systemPrompt: null,
  aiProvider: 'openai',
  aiModel: 'openai/gpt-5.4-nano',
  includeDrivePrompt: false,
};

const validBody = {
  model: 'ps-agent://page-123',
  messages: [{ role: 'user', id: 'msg-1', content: 'Hello', parts: [{ type: 'text', text: 'Hello' }] }],
};

const makeRequest = (body: unknown, authHeader = 'Bearer mcp_test123') =>
  new Request('http://localhost/api/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: authHeader },
    body: JSON.stringify(body),
  });

describe('POST /api/v1/chat/completions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mcpAuth);
    vi.mocked(checkMCPPageScope).mockResolvedValue(null);
    vi.mocked(canPrincipalViewPage).mockResolvedValue(true);
    vi.mocked(canPrincipalEditPage).mockResolvedValue(true);
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([agentPage]),
      }),
    } as unknown as ReturnType<typeof db.select>);
    vi.mocked(messageRepository.getMessagesForPage).mockResolvedValue([]);
    vi.mocked(canConsumeAI).mockResolvedValue({ allowed: true, reason: 'unlimited' });
    vi.mocked(hasFileParts).mockReturnValue(false);
    vi.mocked(hasVisionCapability).mockReturnValue(true);
    vi.mocked(validateUserMessageFileParts).mockReturnValue({ valid: true, filePartCount: 0 });
  });

  test('returns 402 when the prepaid credit gate denies the request', async () => {
    vi.mocked(canConsumeAI).mockResolvedValue({ allowed: false, reason: 'out_of_credits' });
    const response = await POST(makeRequest(validBody));
    const body = await response.json();
    assert({
      given: 'a user who is out of AI credits',
      should: 'return 402 with an out_of_credits error and not start the stream',
      actual: { status: response.status, error: body.error },
      expected: { status: 402, error: 'out_of_credits' },
    });
  });

  test('POL-8 (partial) the page\'s drive is named to the provider factory, and an org-policy refusal is a 403 naming the policy (not a 500, not a substitution)', async () => {
    const { createAIProvider } = await import('@/lib/ai/core/provider-factory');
    vi.mocked(createAIProvider).mockResolvedValueOnce({ error: "This organization doesn't allow that AI model.", status: 403, code: 'org_policy', policy: 'modelAllowlist' } as never);

    const response = await POST(makeRequest(validBody));
    const body = await response.json();

    expect(vi.mocked(createAIProvider).mock.calls.at(-1)?.[2]).toEqual({
      driveId: 'drive-abc',
      contentDriveIds: ['drive-abc'],
      // BYOK: the run this call belongs to (a stateless MCP call names no session or conversation).
      modelCall: { sessionId: null, conversationId: null },
    });
    expect({ status: response.status, code: body.code, policy: body.policy }).toEqual({ status: 403, code: 'org_policy', policy: 'modelAllowlist' });
  });

  test('WAL-8 (partial) the plan is judged again on the source the gate HELD: a pre-read Business that the gate moved onto Free own credits is refused 403 and its hold freed (D-OW-64)', async () => {
    const { createAIProvider } = await import('@/lib/ai/core/provider-factory');
    const { resolveEntitlementTier } = await import('@pagespace/lib/billing/credit-gate');
    const mode = process.env.DEPLOYMENT_MODE;
    process.env.DEPLOYMENT_MODE = 'cloud';
    try {
      vi.mocked(createAIProvider).mockResolvedValueOnce({ model: {}, provider: 'openai', modelName: 'openai/gpt-6-sol' } as never);
      vi.mocked(resolveEntitlementTier).mockResolvedValueOnce('business');
      vi.mocked(canConsumeAI).mockResolvedValueOnce({ allowed: true, reason: 'ok', holdId: 'h-held', walletId: 'w-own', spendSource: 'own_credits', entitlementTier: 'free' });
      vi.mocked(releaseHold).mockClear();

      const refused = await POST(makeRequest(validBody));

      expect(refused.status).toBe(403);
      expect((await refused.json()).error).toBe('Subscription required');
      expect(releaseHold).toHaveBeenCalledWith('h-held');
    } finally {
      process.env.DEPLOYMENT_MODE = mode;
    }
  });

  test('POL-8 (partial) WAL-8 (partial) the pro-model gate takes the tier of whoever FUNDS the call, resolved on its spend', async () => {
    const { createAIProvider } = await import('@/lib/ai/core/provider-factory');
    const { resolveEntitlementTier } = await import('@pagespace/lib/billing/credit-gate');
    const mode = process.env.DEPLOYMENT_MODE;
    process.env.DEPLOYMENT_MODE = 'cloud';
    try {
      // A paid-tier model: the org drive's wallet (Business) funds it, so it runs.
      vi.mocked(createAIProvider).mockResolvedValueOnce({ model: {}, provider: 'openai', modelName: 'openai/gpt-6-sol' } as never);
      vi.mocked(resolveEntitlementTier).mockResolvedValueOnce('business');
      expect((await POST(makeRequest(validBody))).status).not.toBe(403);
      expect(vi.mocked(resolveEntitlementTier).mock.calls.at(-1)?.[2]).toEqual({ kind: 'drive', driveId: 'drive-abc', chosen: null });

      // The funder is on Free: a tier block, before any hold.
      vi.mocked(canConsumeAI).mockClear();
      vi.mocked(createAIProvider).mockResolvedValueOnce({ model: {}, provider: 'openai', modelName: 'openai/gpt-6-sol' } as never);
      vi.mocked(resolveEntitlementTier).mockResolvedValueOnce('free');
      const refused = await POST(makeRequest(validBody));
      expect(refused.status).toBe(403);
      expect((await refused.json()).error).toBe('Subscription required');
      expect(canConsumeAI).not.toHaveBeenCalled();
    } finally {
      if (mode === undefined) delete process.env.DEPLOYMENT_MODE;
      else process.env.DEPLOYMENT_MODE = mode;
    }
  });

  test('SPEND-3 (partial) a thread names its conversation so the gate reads its stored source; a stateless call names none', async () => {
    await POST(makeRequest({ ...validBody, conversation_id: 'conv-abc' }));
    expect(vi.mocked(canConsumeAI).mock.calls[0]?.[2]?.spend).toEqual({ kind: 'drive', driveId: 'drive-abc', chosen: null, conversationId: 'conv-abc' });
    vi.mocked(canConsumeAI).mockClear();
    await POST(makeRequest(validBody));
    expect(vi.mocked(canConsumeAI).mock.calls[0]?.[2]?.spend).toEqual({ kind: 'drive', driveId: 'drive-abc', chosen: null });
  });

  test('SPEND-7 (partial) a completion whose caller names its session in drive A (drive_context) spends in A, bills its usage row there, and carries no drive-B stored source', async () => {
    vi.mocked(canConsumeAI).mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'h1', walletId: 'w-a' });
    const response = await POST(makeRequest({ ...validBody, conversation_id: 'conv-abc', drive_context: 'drive-a' }));
    expect(response.status).toBe(200);
    expect(vi.mocked(canConsumeAI).mock.calls[0]?.[2]?.spend).toEqual({ kind: 'drive', driveId: 'drive-a', chosen: null });
    await response.text();
    expect(AIMonitoring.trackUsage).toHaveBeenCalledWith(expect.objectContaining({ driveId: 'drive-a', walletId: 'w-a' }));
  });

  test('SPEND-7 (partial) an API client thread is a session in its own drive: it spends there with its stored source, and drive_context cannot move it', async () => {
    const { conversationRepository } = await import('@/lib/repositories/conversation-repository');
    vi.mocked(conversationRepository.getConversation).mockResolvedValueOnce({
      id: 'conv-abc', userId: 'user-1', isActive: true, type: 'client', agentPageId: null, contextId: 'drive-a', title: null, createdAt: new Date(), updatedAt: new Date(),
    } as never);
    const { isPrincipalDriveMember } = await import('@/lib/auth');
    vi.mocked(isPrincipalDriveMember).mockImplementation(async (_auth, driveId: string) => driveId === 'drive-a' || driveId === 'drive-b');
    await POST(makeRequest({ ...validBody, conversation_id: 'conv-abc', drive_context: 'drive-b' }));
    expect(vi.mocked(canConsumeAI).mock.calls[0]?.[2]?.spend).toEqual({ kind: 'drive', driveId: 'drive-a', chosen: null, conversationId: 'conv-abc' });
    vi.mocked(isPrincipalDriveMember).mockImplementation(async (_auth, driveId: string) => driveId === 'drive-a');
  });

  test.each([false, true])('SPEND-7 (partial) a client thread opened in a drive the caller cannot use is refused 403 at use and left unclaimed — its drive is never taken on trust (D-OW-64), client_manages_history: %s', async (clientManagesHistory) => {
    const { conversationRepository } = await import('@/lib/repositories/conversation-repository');
    vi.mocked(conversationRepository.getConversation).mockResolvedValueOnce({
      id: 'conv-abc', userId: 'user-1', isActive: true, type: 'client', agentPageId: null, contextId: 'drive-not-mine', title: null, createdAt: new Date(), updatedAt: new Date(),
    } as never);
    vi.mocked(canConsumeAI).mockClear();
    vi.mocked(conversationRepository.stampClientConversationPage).mockClear();
    const response = await POST(makeRequest({ ...validBody, conversation_id: 'conv-abc', client_manages_history: clientManagesHistory }));
    expect(response.status).toBe(403);
    expect(canConsumeAI).not.toHaveBeenCalled();
    expect(conversationRepository.stampClientConversationPage).not.toHaveBeenCalled();
  });

  test('POL-8 (partial) a completion run from a session in another drive is judged by the agent drive\'s org policy too (D-OW-64)', async () => {
    const { createAIProvider } = await import('@/lib/ai/core/provider-factory');
    await POST(makeRequest({ ...validBody, drive_context: 'drive-a' }));
    expect(vi.mocked(createAIProvider).mock.calls.at(-1)?.[2]).toEqual({
      driveId: 'drive-a',
      contentDriveIds: ['drive-abc'],
      modelCall: { sessionId: null, conversationId: null },
    });
  });

  test('SPEND-7 (partial) a drive_context the caller cannot use is refused 403 before anything is reserved', async () => {
    vi.mocked(canConsumeAI).mockClear();
    const response = await POST(makeRequest({ ...validBody, drive_context: 'drive-not-mine' }));
    expect(response.status).toBe(403);
    expect(canConsumeAI).not.toHaveBeenCalled();
  });

  test('SPEND-4 (partial) a drive rule that moved the call to another source is reported on the stream response, from and to', async () => {
    vi.mocked(canConsumeAI).mockResolvedValue({
      allowed: true, reason: 'ok', holdId: 'h1', walletId: 'w-own', spendSource: 'own_credits',
      fallback: { from: 'drive_wallet', to: 'own_credits' },
    });
    const response = await POST(makeRequest(validBody));
    expect(response.status).toBe(200);
    expect(readSpendFallbackHeaders(response.headers)).toEqual({ from: 'drive_wallet', to: 'own_credits', walletId: 'w-own' });
  });

  test('SPEND-4 (partial) a call that spent the source it named carries no fallback headers', async () => {
    vi.mocked(canConsumeAI).mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'h1', walletId: 'w-product', spendSource: 'drive_wallet' });
    const response = await POST(makeRequest(validBody));
    expect(readSpendFallbackHeaders(response.headers)).toBeNull();
  });

  test('proceeds to a 200 stream when the credit gate allows', async () => {
    vi.mocked(canConsumeAI).mockResolvedValue({ allowed: true, reason: 'ok' });
    const response = await POST(makeRequest(validBody));
    assert({
      given: 'a user with available credits (gate allowed)',
      should: 'return a 200 SSE stream',
      actual: { status: response.status, contentType: response.headers.get('content-type') },
      expected: { status: 200, contentType: 'text/event-stream' },
    });
  });

  test('returns 400 and never touches the credit gate when an image is sent to a non-vision model', async () => {
    vi.mocked(hasFileParts).mockReturnValue(true);
    vi.mocked(hasVisionCapability).mockReturnValue(false);
    const bodyWithImage = {
      model: 'ps-agent://page-123',
      messages: [{
        role: 'user',
        id: 'msg-1',
        content: 'What is in this image?',
        parts: [
          { type: 'text', text: 'What is in this image?' },
          { type: 'file', url: 'data:image/png;base64,aGVsbG8=', mediaType: 'image/png' },
        ],
      }],
    };
    const response = await POST(makeRequest(bodyWithImage));
    const body = await response.json();
    assert({
      given: 'a user message with a file part sent to an agent configured with a non-vision model',
      should: 'return 400 with a descriptive error and never call the prepaid credit gate',
      actual: { status: response.status, error: body.error, creditGateCalled: vi.mocked(canConsumeAI).mock.calls.length > 0 },
      expected: {
        status: 400,
        error: `The selected model "${agentPage.aiModel}" does not support image attachments. Please choose a vision-capable model.`,
        creditGateCalled: false,
      },
    });
  });

  test('returns 400 when file-part validation fails, before the credit gate', async () => {
    vi.mocked(hasFileParts).mockReturnValue(true);
    vi.mocked(validateUserMessageFileParts).mockReturnValue({ valid: false, error: 'Image "cat.png" exceeds the 4MB size limit', filePartCount: 1 });
    const bodyWithImage = {
      model: 'ps-agent://page-123',
      messages: [{
        role: 'user',
        id: 'msg-1',
        content: 'What is in this image?',
        parts: [{ type: 'file', url: 'data:image/png;base64,aGVsbG8=', mediaType: 'image/png' }],
      }],
    };
    const response = await POST(makeRequest(bodyWithImage));
    const body = await response.json();
    assert({
      given: 'a user message with a file part that fails size/format validation',
      should: 'return 400 with the validation error and never call the prepaid credit gate',
      actual: { status: response.status, error: body.error, creditGateCalled: vi.mocked(canConsumeAI).mock.calls.length > 0 },
      expected: { status: 400, error: 'Image "cat.png" exceeds the 4MB size limit', creditGateCalled: false },
    });
  });

  test('validates file parts in earlier user messages, not just the final one', async () => {
    vi.mocked(hasFileParts).mockImplementation((message: UIMessage) => message.id === 'msg-1');
    vi.mocked(validateUserMessageFileParts).mockReturnValue({ valid: false, error: 'Image "cat.png" exceeds the 4MB size limit', filePartCount: 1 });
    const bodyWithEarlierImage = {
      model: 'ps-agent://page-123',
      messages: [
        {
          role: 'user',
          id: 'msg-1',
          content: 'What is in this image?',
          parts: [{ type: 'file', url: 'data:image/png;base64,aGVsbG8=', mediaType: 'image/png' }],
        },
        { role: 'assistant', id: 'msg-2', content: 'A cat.', parts: [{ type: 'text', text: 'A cat.' }] },
        { role: 'user', id: 'msg-3', content: 'Thanks!', parts: [{ type: 'text', text: 'Thanks!' }] },
      ],
    };
    const response = await POST(makeRequest(bodyWithEarlierImage));
    const body = await response.json();
    assert({
      given: 'a resent full history where only an EARLIER user message carries an invalid file part and the final message is text-only',
      should: 'still return 400 from file-part validation and never call the prepaid credit gate',
      actual: { status: response.status, error: body.error, creditGateCalled: vi.mocked(canConsumeAI).mock.calls.length > 0 },
      expected: { status: 400, error: 'Image "cat.png" exceeds the 4MB size limit', creditGateCalled: false },
    });
  });

  test('refuses a blocklisted attachment in a stateless call (no conversation_id) before the credit gate and the model', async () => {
    vi.mocked(hasFileParts).mockImplementation((message: UIMessage) => message.id === 'msg-1');
    vi.mocked(screenFilePartsAgainstBlocklist).mockResolvedValueOnce({ parts: [], blockedHashes: ['ab'.repeat(32)] });
    const body = {
      model: 'ps-agent://page-123',
      messages: [
        {
          role: 'user',
          id: 'msg-1',
          content: 'What is in this image?',
          parts: [{ type: 'file', url: 'data:image/png;base64,aGVsbG8=', mediaType: 'image/png' }],
        },
        { role: 'user', id: 'msg-3', content: 'Thanks!', parts: [{ type: 'text', text: 'Thanks!' }] },
      ],
    };
    const response = await POST(makeRequest(body));
    assert({
      given: 'a stateless request whose EARLIER message carries an attachment on the content blocklist',
      should: 'return the neutral 422, never reserve credit, and never call the model',
      actual: {
        status: response.status,
        body: await response.json(),
        screenedUser: vi.mocked(screenFilePartsAgainstBlocklist).mock.calls[0]?.[1],
        creditGateCalled: vi.mocked(canConsumeAI).mock.calls.length > 0,
        streamTextCalls: vi.mocked(streamText).mock.calls.length,
      },
      expected: {
        status: 422,
        body: { error: "This file can't be uploaded" },
        screenedUser: { userId: mcpAuth.userId },
        creditGateCalled: false,
        streamTextCalls: 0,
      },
    });
  });

  test('screens the file parts of every request message against the blocklist in ONE lookup', async () => {
    vi.mocked(hasFileParts).mockImplementation((message: UIMessage) => message.parts.some(p => p.type === 'file'));
    const first = { type: 'file', url: 'data:image/png;base64,aGVsbG8=', mediaType: 'image/png' };
    const second = { type: 'file', url: 'data:image/png;base64,d29ybGQ=', mediaType: 'image/png' };
    const body = {
      model: 'ps-agent://page-123',
      client_manages_history: true,
      messages: [
        { role: 'user', id: 'msg-1', content: 'one', parts: [first] },
        { role: 'assistant', id: 'msg-2', content: 'two', parts: [second] },
        { role: 'user', id: 'msg-3', content: 'Thanks!', parts: [{ type: 'text', text: 'Thanks!' }] },
      ],
    };
    const response = await POST(makeRequest(body));
    const calls = vi.mocked(screenFilePartsAgainstBlocklist).mock.calls;
    assert({
      given: 'a resent history with file parts on a user AND an assistant message, none blocked',
      should: 'screen both parts in a single blocklist call and carry on to the model',
      actual: {
        calls: calls.length,
        screenedUrls: (calls[0]?.[0] as Array<{ url?: string }> | undefined)?.map(p => p.url),
        status: response.status,
      },
      expected: { calls: 1, screenedUrls: [first.url, second.url], status: 200 },
    });
  });

  test('screens the image bytes of a client-supplied read_page visual result, and refuses a blocked one', async () => {
    const imageBase64 = Buffer.from('blocked-bytes').toString('base64');
    vi.mocked(screenFilePartsAgainstBlocklist).mockResolvedValueOnce({ parts: [], blockedHashes: ['ab'.repeat(32)] });
    const body = {
      model: 'ps-agent://page-123',
      client_manages_history: true,
      messages: [
        {
          role: 'assistant',
          id: 'msg-1',
          content: '',
          parts: [{
            type: 'tool-read_page',
            toolCallId: 'call-1',
            state: 'output-available',
            input: { pageId: 'p' },
            output: { success: true, type: 'visual_content_delivered', mimeType: 'image/png', imageBase64, message: 'here' },
          }],
        },
        { role: 'user', id: 'msg-2', content: 'Thanks!', parts: [{ type: 'text', text: 'Thanks!' }] },
      ],
    };
    const response = await POST(makeRequest(body));
    const screened = vi.mocked(screenFilePartsAgainstBlocklist).mock.calls[0]?.[0] as Array<{ type: string; url?: string }> | undefined;
    assert({
      given: 'a resent history whose assistant turn carries a read_page visual result with image bytes (no file parts at all)',
      should: 'screen those bytes as a data: file part and return the neutral 422 before the credit gate and the model',
      actual: {
        screened: screened?.map(p => ({ type: p.type, url: p.url })),
        status: response.status,
        creditGateCalled: vi.mocked(canConsumeAI).mock.calls.length > 0,
        streamTextCalls: vi.mocked(streamText).mock.calls.length,
      },
      expected: {
        screened: [{ type: 'file', url: `data:application/octet-stream;base64,${imageBase64}` }],
        status: 422,
        creditGateCalled: false,
        streamTextCalls: 0,
      },
    });
  });

  test('refuses a client-supplied read_page visual result whose imageBase64 is not decodable, before the gate and the model', async () => {
    const body = {
      model: 'ps-agent://page-123',
      client_manages_history: true,
      messages: [
        {
          role: 'assistant',
          id: 'msg-1',
          content: '',
          parts: [{
            type: 'tool-read_page',
            toolCallId: 'call-1',
            state: 'output-available',
            input: { pageId: 'p' },
            output: { success: true, type: 'visual_content_delivered', mimeType: 'image/png;charset=utf-8', imageBase64: '%%%not-base64%%%', message: 'here' },
          }],
        },
        { role: 'user', id: 'msg-2', content: 'Thanks!', parts: [{ type: 'text', text: 'Thanks!' }] },
      ],
    };
    const response = await POST(makeRequest(body));
    assert({
      given: 'a read_page visual result whose bytes cannot be decoded, so cannot be hashed',
      should: 'fail closed with the neutral 422 and never reserve credit or call the model',
      actual: {
        status: response.status,
        creditGateCalled: vi.mocked(canConsumeAI).mock.calls.length > 0,
        streamTextCalls: vi.mocked(streamText).mock.calls.length,
      },
      expected: { status: 422, creditGateCalled: false, streamTextCalls: 0 },
    });
  });

  test('applies the vision-capability gate to images in earlier user messages', async () => {
    vi.mocked(hasFileParts).mockImplementation((message: UIMessage) => message.id === 'msg-1');
    vi.mocked(hasVisionCapability).mockReturnValue(false);
    const bodyWithEarlierImage = {
      model: 'ps-agent://page-123',
      messages: [
        {
          role: 'user',
          id: 'msg-1',
          content: 'What is in this image?',
          parts: [{ type: 'file', url: 'data:image/png;base64,aGVsbG8=', mediaType: 'image/png' }],
        },
        { role: 'assistant', id: 'msg-2', content: 'A cat.', parts: [{ type: 'text', text: 'A cat.' }] },
        { role: 'user', id: 'msg-3', content: 'Thanks!', parts: [{ type: 'text', text: 'Thanks!' }] },
      ],
    };
    const response = await POST(makeRequest(bodyWithEarlierImage));
    const body = await response.json();
    assert({
      given: 'a resent full history with a valid image in an EARLIER user message and a non-vision model',
      should: 'return 400 from the vision gate and never call the prepaid credit gate',
      actual: { status: response.status, error: body.error, creditGateCalled: vi.mocked(canConsumeAI).mock.calls.length > 0 },
      expected: {
        status: 400,
        error: `The selected model "${agentPage.aiModel}" does not support image attachments. Please choose a vision-capable model.`,
        creditGateCalled: false,
      },
    });
  });

  test('rejects invalid file parts on assistant-role messages too', async () => {
    vi.mocked(hasFileParts).mockImplementation((message: UIMessage) => message.role === 'assistant');
    vi.mocked(validateUserMessageFileParts).mockReturnValue({ valid: false, error: 'Image "x.png" is not a valid data URL', filePartCount: 1 });
    const bodyWithAssistantImage = {
      model: 'ps-agent://page-123',
      messages: [
        { role: 'user', id: 'msg-1', content: 'Draw a cat.', parts: [{ type: 'text', text: 'Draw a cat.' }] },
        {
          role: 'assistant',
          id: 'msg-2',
          content: '',
          parts: [{ type: 'file', url: 'https://attacker.example/x.png', mediaType: 'image/png' }],
        },
        { role: 'user', id: 'msg-3', content: 'Another one.', parts: [{ type: 'text', text: 'Another one.' }] },
      ],
    };
    const response = await POST(makeRequest(bodyWithAssistantImage));
    const body = await response.json();
    assert({
      given: 'a resent history where an ASSISTANT-role message carries an invalid file part (e.g. a remote URL)',
      should: 'return 400 from file-part validation instead of letting non-user roles bypass the gate',
      actual: { status: response.status, error: body.error, creditGateCalled: vi.mocked(canConsumeAI).mock.calls.length > 0 },
      expected: { status: 400, error: 'Image "x.png" is not a valid data URL', creditGateCalled: false },
    });
  });

  test('refuses a request naming a stored image the caller may not use, in any of its messages', async () => {
    vi.mocked(hasFileParts).mockImplementation((message: UIMessage) => message.id === 'msg-1');
    vi.mocked(mayUseStoredImages).mockResolvedValueOnce(false);
    const response = await POST(makeRequest({
      model: 'ps-agent://page-123',
      messages: [
        { role: 'user', id: 'msg-1', content: '', parts: [{ type: 'file', url: `chat-attachments/${'a'.repeat(64)}/original`, mediaType: 'image/png' }] },
        { role: 'user', id: 'msg-2', content: 'What is it?', parts: [{ type: 'text', text: 'What is it?' }] },
      ],
    }));
    assert({
      given: 'an earlier message of a stateless request naming a stored image that is not the caller\'s to use',
      should: 'return 400 before the credit gate and the model',
      actual: {
        status: response.status,
        asked: vi.mocked(mayUseStoredImages).mock.calls.at(-1)?.map((arg) => (Array.isArray(arg) ? arg.map((m) => m.id) : arg)),
        creditGateCalled: vi.mocked(canConsumeAI).mock.calls.length > 0,
      },
      expected: { status: 400, asked: [['msg-1'], null], creditGateCalled: false },
    });
  });

  test('a valid image on a vision-capable model passes the gate and reaches the credit gate', async () => {
    vi.mocked(hasFileParts).mockReturnValue(true);
    const bodyWithImage = {
      model: 'ps-agent://page-123',
      messages: [{
        role: 'user',
        id: 'msg-1',
        content: 'What is in this image?',
        parts: [
          { type: 'text', text: 'What is in this image?' },
          { type: 'file', url: 'data:image/png;base64,aGVsbG8=', mediaType: 'image/png' },
        ],
      }],
    };
    const response = await POST(makeRequest(bodyWithImage));
    assert({
      given: 'a valid image sent to a vision-capable model by an authorized caller with credits',
      should: 'proceed through the image gate to the credit gate and return a 200 SSE stream',
      actual: {
        status: response.status,
        contentType: response.headers.get('content-type'),
        creditGateCalled: vi.mocked(canConsumeAI).mock.calls.length > 0,
      },
      expected: { status: 200, contentType: 'text/event-stream', creditGateCalled: true },
    });
  });

  test('returns 403 to a caller without page access before any vision error can reveal the agent model', async () => {
    vi.mocked(canPrincipalViewPage).mockResolvedValue(false);
    vi.mocked(hasFileParts).mockReturnValue(true);
    vi.mocked(hasVisionCapability).mockReturnValue(false);
    const bodyWithImage = {
      model: 'ps-agent://page-123',
      messages: [{
        role: 'user',
        id: 'msg-1',
        content: 'What is in this image?',
        parts: [{ type: 'file', url: 'data:image/png;base64,aGVsbG8=', mediaType: 'image/png' }],
      }],
    };
    const response = await POST(makeRequest(bodyWithImage));
    const body = await response.json();
    assert({
      given: 'an authenticated caller with a valid image who lacks view permission on a non-vision agent page',
      should: 'return the permission 403 rather than the vision 400 that would leak the configured model',
      actual: { status: response.status, error: body.error, leaksModel: String(body.error).includes(String(agentPage.aiModel)) },
      expected: { status: 403, error: 'Access denied', leaksModel: false },
    });
  });

  test('returns 401 when auth fails', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue({
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    });
    const response = await POST(makeRequest(validBody));
    assert({
      given: 'a request with no valid MCP token',
      should: 'return 401 Unauthorized',
      actual: response.status,
      expected: 401,
    });
  });

  test('returns 400 when model field is missing', async () => {
    const response = await POST(makeRequest({ messages: validBody.messages }));
    const body = await response.json();
    assert({
      given: 'a request body without a model field',
      should: 'return 400 with an error message',
      actual: { status: response.status, hasError: typeof body.error === 'string' },
      expected: { status: 400, hasError: true },
    });
  });

  test('returns 400 when model format is unsupported', async () => {
    const response = await POST(makeRequest({ ...validBody, model: 'gpt-4o' }));
    assert({
      given: 'a model string not starting with ps-agent://',
      should: 'return 400',
      actual: response.status,
      expected: 400,
    });
  });

  test('returns 403 when MCP scope check fails', async () => {
    vi.mocked(checkMCPPageScope).mockResolvedValue(
      NextResponse.json({ error: 'Scope violation' }, { status: 403 }),
    );
    const response = await POST(makeRequest(validBody));
    assert({
      given: 'a valid token that does not cover the requested agent page drive',
      should: 'return 403 Forbidden',
      actual: response.status,
      expected: 403,
    });
  });

  test('returns 404 when agent page does not exist', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    } as unknown as ReturnType<typeof db.select>);
    const response = await POST(makeRequest(validBody));
    assert({
      given: 'a model URI pointing to a page that does not exist',
      should: 'return 404 Not Found',
      actual: response.status,
      expected: 404,
    });
  });

  test('returns 404 when page exists but is not an AI_CHAT type', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([{ ...agentPage, type: 'DOCUMENT' }]),
      }),
    } as unknown as ReturnType<typeof db.select>);
    const response = await POST(makeRequest(validBody));
    assert({
      given: 'a model URI pointing to a non-AI_CHAT page',
      should: 'return 404 Not Found',
      actual: response.status,
      expected: 404,
    });
  });

  test('returns 403 when the caller can view but cannot edit the agent page', async () => {
    vi.mocked(canPrincipalViewPage).mockResolvedValue(true);
    vi.mocked(canPrincipalEditPage).mockResolvedValue(false);
    const response = await POST(makeRequest(validBody));
    assert({
      given: 'a view-only caller (no edit permission) on an agent that exposes write tools',
      should: 'return 403 so a view-only user cannot drive server-side tool writes',
      actual: response.status,
      expected: 403,
    });
  });

  test('returns 200 SSE stream with correct content-type on success', async () => {
    const response = await POST(makeRequest(validBody));
    assert({
      given: 'a valid MCP token, valid body, and an accessible agent page',
      should: 'return 200 with text/event-stream content-type',
      actual: {
        status: response.status,
        contentType: response.headers.get('content-type'),
      },
      expected: {
        status: 200,
        contentType: 'text/event-stream',
      },
    });
  });

  test('SSE stream contains OpenAI-shaped chunks', async () => {
    const response = await POST(makeRequest(validBody));
    const text = await response.text();
    const lines = text.split('\n').filter((l) => l.startsWith('data:') && l !== 'data: [DONE]');
    const firstChunk = JSON.parse(lines[0].replace(/^data: /, ''));
    assert({
      given: 'a successful inference stream',
      should: 'emit OpenAI ChatCompletionChunk objects with the correct shape',
      actual: {
        hasId: typeof firstChunk.id === 'string',
        object: firstChunk.object,
        hasChoices: Array.isArray(firstChunk.choices) && firstChunk.choices.length > 0,
      },
      expected: {
        hasId: true,
        object: 'chat.completion.chunk',
        hasChoices: true,
      },
    });
  });

  test('does not require X-Browser-Session-Id header', async () => {
    const requestWithoutSessionId = new Request('http://localhost/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer mcp_test123' },
      body: JSON.stringify(validBody),
    });
    const response = await POST(requestWithoutSessionId);
    assert({
      given: 'a valid request without an X-Browser-Session-Id header',
      should: 'not return 400 (browser session ID is not required on this MCP-only path)',
      actual: response.status === 400,
      expected: false,
    });
  });

  test('calls AIMonitoring.trackUsage with token counts after stream completes', async () => {
    const response = await POST(makeRequest(validBody));
    await response.text();
    const calls = vi.mocked(AIMonitoring.trackUsage).mock.calls;
    assert({
      given: 'a successful inference stream',
      should: 'call AIMonitoring.trackUsage with inputTokens and outputTokens from totalUsage',
      actual: calls.length > 0
        ? { inputTokens: calls[0][0].inputTokens, outputTokens: calls[0][0].outputTokens, via: (calls[0][0].metadata as Record<string, unknown>)?.via }
        : null,
      expected: { inputTokens: 10, outputTokens: 5, via: 'openai_api_v1' },
    });
  });

  test('AIMonitoring.trackUsage failure does not break the SSE stream', async () => {
    vi.mocked(AIMonitoring.trackUsage).mockRejectedValueOnce(new Error('monitoring down'));
    const response = await POST(makeRequest(validBody));
    assert({
      given: 'AIMonitoring.trackUsage throwing an error',
      should: 'still return a 200 SSE response',
      actual: { status: response.status, contentType: response.headers.get('content-type') },
      expected: { status: 200, contentType: 'text/event-stream' },
    });
  });

  test('thread mode: calls getMessagesForPage with pageId and conversationId', async () => {
    const dbMessages = [
      { id: 'db-1', pageId: 'page-123', conversationId: 'conv-abc', userId: 'user-1', role: 'user', content: 'Prior message', messageType: 'standard' as const, isActive: true, createdAt: new Date(), editedAt: null, toolCalls: null, toolResults: null, status: 'complete' as const, source: null },
      { id: 'db-2', pageId: 'page-123', conversationId: 'conv-abc', userId: null, role: 'assistant', content: 'Prior response', messageType: 'standard' as const, isActive: true, createdAt: new Date(), editedAt: null, toolCalls: null, toolResults: null, status: 'complete' as const, source: null },
    ];
    vi.mocked(messageRepository.getMessagesForPage).mockResolvedValueOnce(dbMessages);
    const response = await POST(makeRequest({ ...validBody, conversation_id: 'conv-abc' }));
    const calls = vi.mocked(messageRepository.getMessagesForPage).mock.calls;
    assert({
      given: 'a request with a valid conversation_id',
      should: 'call getMessagesForPage with the pageId and conversationId and return 200',
      actual: {
        status: response.status,
        calledWithPageId: calls[0]?.[1],
        calledWithConvId: calls[0]?.[2],
      },
      expected: {
        status: 200,
        calledWithPageId: 'page-123',
        calledWithConvId: 'conv-abc',
      },
    });
  });

  test('thread mode: empty history is allowed (first message in thread)', async () => {
    vi.mocked(messageRepository.getMessagesForPage).mockResolvedValueOnce([]);
    const response = await POST(makeRequest({ ...validBody, conversation_id: 'conv-new' }));
    assert({
      given: 'a thread mode request where no prior messages exist',
      should: 'still return a 200 SSE stream',
      actual: response.status,
      expected: 200,
    });
  });

  test('thread mode: DB history messages are prepended before the new user message', async () => {
    const dbMessages = [
      { id: 'db-1', pageId: 'page-123', conversationId: 'conv-abc', userId: 'user-1', role: 'user', content: 'Prior question', messageType: 'standard' as const, isActive: true, createdAt: new Date(), editedAt: null, toolCalls: null, toolResults: null, status: 'complete' as const, source: null },
      { id: 'db-2', pageId: 'page-123', conversationId: 'conv-abc', userId: null, role: 'assistant', content: 'Prior answer', messageType: 'standard' as const, isActive: true, createdAt: new Date(), editedAt: null, toolCalls: null, toolResults: null, status: 'complete' as const, source: null },
    ];
    vi.mocked(messageRepository.getMessagesForPage).mockResolvedValueOnce(dbMessages);
    await POST(makeRequest({ ...validBody, conversation_id: 'conv-abc' }));
    const sanitizeCalls = vi.mocked(sanitizeMessagesForModel).mock.calls;
    assert({
      given: 'a thread mode request with 2 prior DB messages and 1 new user message',
      should: 'pass 3 messages to sanitizeMessagesForModel (2 history + 1 new)',
      actual: sanitizeCalls[0]?.[0]?.length,
      expected: 3,
    });
  });

  test('thread mode: names the skills the thread lost on the new user message (#3548)', async () => {
    const load = (id: string, output: string) => ({
      id, role: 'assistant' as const,
      parts: [{ type: 'tool-load_skill', toolCallId: id, state: 'output-available', input: { name: 'spreadsheets' }, output }],
    }) as unknown as UIMessage;
    const row = { id: 'db-1', pageId: 'page-123', conversationId: 'conv-abc', userId: null, role: 'assistant', content: '', messageType: 'standard' as const, isActive: true, createdAt: new Date(), editedAt: null, toolCalls: null, toolResults: null, status: 'complete' as const, source: null };
    const whole = '<skill_instructions name="spreadsheets">\nrules\n</skill_instructions>';
    const lastSent = async (output: string) => {
      vi.mocked(messageRepository.getMessagesForPage).mockResolvedValueOnce([{ ...row, id: 'db-0', role: 'user', content: 'Prior question' }, row]);
      vi.mocked(convertDbMessageToUIMessage).mockResolvedValueOnce({ id: 'db-0', role: 'user', parts: [{ type: 'text', text: 'Prior question' }] }).mockResolvedValueOnce(load('db-1', output));
      await POST(makeRequest({ ...validBody, conversation_id: 'conv-abc' }));
      return JSON.stringify(vi.mocked(streamText).mock.calls.at(-1)?.[0]?.messages?.at(-1));
    };
    assert({
      given: 'a thread whose skill was only ever cut short, and one that still holds it whole',
      should: 'carry the notice only when the instructions are not whole',
      actual: [(await lastSent(whole.slice(0, 45))).includes('LOST spreadsheets'), (await lastSent(whole)).includes('LOST')],
      expected: [true, false],
    });
  });

  test('openai mode: caller-supplied system message is hoisted into the system prompt', async () => {
    // Extract real part text so the assertion can distinguish the caller's system content.
    vi.mocked(extractMessageContent).mockImplementation((m: UIMessage) =>
      (m.parts ?? [])
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map(p => p.text)
        .join('')
    );
    await POST(makeRequest({
      model: 'ps-agent://page-123',
      messages: [
        { role: 'system', id: 'sys-1', content: 'Answer only JSON', parts: [{ type: 'text', text: 'Answer only JSON' }] },
        { role: 'user', id: 'msg-1', content: 'Hi', parts: [{ type: 'text', text: 'Hi' }] },
      ],
    }));
    const systemArg = vi.mocked(streamText).mock.calls[0]?.[0]?.system;
    assert({
      given: 'an OpenAI-style request carrying a caller system message',
      should: 'hoist the caller system content into the system: option instead of silently dropping it',
      actual: typeof systemArg === 'string' && systemArg.includes('Answer only JSON'),
      expected: true,
    });
  });

  test('openai mode: a request without conversation_id persists nothing and still streams', async () => {
    // #2414: the route used to save both sides of a stateless call against a
    // freshly minted conversationId that had no `conversations` row. That
    // column is NOT NULL with an FK, so the save died 23503 in setup and 500'd
    // every default-shaped request. The documented contract for this path is
    // "nothing is kept" (docs/features/agent-api), so the writes go, not the
    // FK — creating the row would have made the stateless path durable.
    const response = await POST(makeRequest(validBody));
    await response.text();
    assert({
      given: 'a request with no conversation_id — the documented stateless path',
      should: 'return a 200 stream while writing no conversation and no message',
      actual: {
        status: response.status,
        conversationsCreated: vi.mocked(conversationRepository.createConversation).mock.calls.length,
        messagesSaved: vi.mocked(messageRepository.savePageMessage).mock.calls.length,
      },
      expected: { status: 200, conversationsCreated: 0, messagesSaved: 0 },
    });
  });

  test('openai mode: a stateless call is still billed for what it burned', async () => {
    // Not persisting is not the same as not charging: the provider ran.
    const response = await POST(makeRequest(validBody));
    await response.text();
    const call = vi.mocked(AIMonitoring.trackUsage).mock.calls[0]?.[0];
    assert({
      given: 'a stateless call that finished normally',
      should: 'still track usage once, against the in-request correlation id',
      actual: {
        count: vi.mocked(AIMonitoring.trackUsage).mock.calls.length,
        conversationId: call?.conversationId,
        success: call?.success,
      },
      expected: { count: 1, conversationId: 'test-id-123', success: true },
    });
  });

  test('thread mode: a supplied conversation_id is what makes the exchange durable', async () => {
    const response = await POST(makeRequest({ ...validBody, conversation_id: 'conv-abc' }));
    await response.text();
    const roles = vi.mocked(messageRepository.savePageMessage).mock.calls.map(c => c[0].role);
    const convIds = vi.mocked(messageRepository.savePageMessage).mock.calls.map(c => c[0].conversationId);
    assert({
      given: 'a thread-mode request whose conversations row already exists',
      should: 'persist both sides against that conversation, without re-creating it',
      actual: {
        roles,
        convIds: [...new Set(convIds)],
        conversationsCreated: vi.mocked(conversationRepository.createConversation).mock.calls.length,
      },
      expected: {
        roles: ['user', 'assistant'],
        convIds: ['conv-abc'],
        conversationsCreated: 0,
      },
    });
  });

  test('openai mode: does not call getMessagesForPage when conversation_id is absent', async () => {
    await POST(makeRequest(validBody));
    assert({
      given: 'a request without a conversation_id',
      should: 'not call getMessagesForPage',
      actual: vi.mocked(messageRepository.getMessagesForPage).mock.calls.length,
      expected: 0,
    });
  });

  test('whitespace-only conversation_id is treated as absent', async () => {
    await POST(makeRequest({ ...validBody, conversation_id: '   ' }));
    assert({
      given: 'a conversation_id containing only whitespace',
      should: 'not call getMessagesForPage',
      actual: vi.mocked(messageRepository.getMessagesForPage).mock.calls.length,
      expected: 0,
    });
  });

  test('successful finish settles billing exactly once with success=true', async () => {
    const response = await POST(makeRequest(validBody));
    await response.text();
    const calls = vi.mocked(AIMonitoring.trackUsage).mock.calls;
    assert({
      given: 'a stream that finishes normally',
      should: 'call AIMonitoring.trackUsage exactly once with success=true and no aborted flag',
      actual: {
        count: calls.length,
        success: calls[0]?.[0]?.success,
        aborted: (calls[0]?.[0]?.metadata as Record<string, unknown> | undefined)?.aborted,
      },
      expected: { count: 1, success: true, aborted: undefined },
    });
  });

  test('consumer disconnect settles billing once as aborted and releases the hold', async () => {
    vi.mocked(canConsumeAI).mockResolvedValueOnce({ allowed: true, reason: 'unlimited', holdId: 'hold-xyz' });

    const ac = new AbortController();
    vi.mocked(streamText).mockImplementationOnce((() => ({
      totalUsage: Promise.resolve({ inputTokens: 7, outputTokens: 3 }),
      steps: Promise.resolve([]),
      toUIMessageStream: async function* () {
        yield { type: 'start' };
        yield { type: 'text-delta', id: 't1', delta: 'Partial' };
        // Simulate the consumer dropping the connection mid-stream: this trips the route's
        // abortController via request.signal. The SDK then ends the stream gracefully (no
        // throw), and the route settles using the abort signal state.
        ac.abort();
      },
    })) as unknown as typeof streamText);

    const req = new Request('http://localhost/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer mcp_test123' },
      body: JSON.stringify(validBody),
      signal: ac.signal,
    });
    const response = await POST(req);
    await response.text();

    const calls = vi.mocked(AIMonitoring.trackUsage).mock.calls;
    assert({
      given: 'a consumer that disconnects mid-stream',
      should: 'settle billing once with holdId, success=false, and metadata.aborted=true',
      actual: {
        count: calls.length,
        holdId: calls[0]?.[0]?.holdId,
        success: calls[0]?.[0]?.success,
        aborted: (calls[0]?.[0]?.metadata as Record<string, unknown> | undefined)?.aborted,
        status: response.status,
      },
      expected: { count: 1, holdId: 'hold-xyz', success: false, aborted: true, status: 200 },
    });
  });

  test('request already aborted before streaming trips the model abort signal', async () => {
    let capturedSignalAborted: boolean | undefined;
    vi.mocked(streamText).mockImplementationOnce(((options: { abortSignal?: AbortSignal }) => {
      // Captured at call time: the route must hand streamText an already-aborted signal
      // when the consumer disconnected during the pre-stream setup.
      capturedSignalAborted = options.abortSignal?.aborted;
      return {
        totalUsage: Promise.resolve({ inputTokens: 0, outputTokens: 0 }),
        steps: Promise.resolve([]),
        toUIMessageStream: async function* () {
          yield { type: 'start' };
        },
      };
    }) as unknown as typeof streamText);

    const preAborted = AbortSignal.abort();
    const req = new Request('http://localhost/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer mcp_test123' },
      body: JSON.stringify(validBody),
      signal: preAborted,
    });
    const response = await POST(req);
    await response.text().catch(() => undefined);

    assert({
      given: 'a request whose signal is already aborted before generation starts',
      should: 'pass an already-aborted abortSignal to streamText so no tokens are burned',
      actual: capturedSignalAborted,
      expected: true,
    });
  });

  test('conversation ownership: returns 404 when conversation_id points to a non-existent conversation', async () => {
    vi.mocked(conversationRepository.getConversation).mockResolvedValueOnce(null);
    const response = await POST(makeRequest({ ...validBody, conversation_id: 'no-such-conv' }));
    assert({
      given: 'a conversation_id that has no matching conversations row',
      should: 'return 404 before starting inference',
      actual: response.status,
      expected: 404,
    });
  });

  test('conversation ownership: returns 404 when conversation belongs to a different user', async () => {
    vi.mocked(conversationRepository.getConversation).mockResolvedValueOnce({
      id: 'conv-other',
      userId: 'other-user',
      isActive: true,
      title: null,
      contextId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      isShared: false,
  agentPageId: null, chosenWalletId: null, rev: 0,
  planPageId: null,
      type: 'client',
      lastMessageAt: null,
    });
    const response = await POST(makeRequest({ ...validBody, conversation_id: 'conv-other' }));
    assert({
      given: 'a conversation_id belonging to a different user',
      should: 'return 404 before starting inference',
      actual: response.status,
      expected: 404,
    });
  });

  test('conversation ownership: proceeds when conversation_id is absent', async () => {
    const response = await POST(makeRequest(validBody));
    assert({
      given: 'a request with no conversation_id',
      should: 'skip the ownership check and return 200',
      actual: response.status,
      expected: 200,
    });
  });

  test('client_manages_history: new conversation auto-creates row and uses client messages', async () => {
    // First getConversation call (ownership check): null — new session
    // Second getConversation call (TOCTOU verify after create): owned by caller
    vi.mocked(conversationRepository.getConversation)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'new-session-uuid',
        userId: 'user-1',
        isActive: true,
        title: null,
        contextId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        isShared: false,
  agentPageId: null, chosenWalletId: null, rev: 0,
  planPageId: null,
        type: 'page',
        lastMessageAt: null,
      });
    const fullHistory = [
      { role: 'user', id: 'msg-0', content: 'First', parts: [{ type: 'text', text: 'First' }] },
      { role: 'assistant', id: 'msg-1', content: 'Hi', parts: [{ type: 'text', text: 'Hi' }] },
      { role: 'user', id: 'msg-2', content: 'Second', parts: [{ type: 'text', text: 'Second' }] },
    ];
    const response = await POST(makeRequest({
      ...validBody,
      messages: fullHistory,
      conversation_id: 'new-session-uuid',
      client_manages_history: true,
    }));
    assert({
      given: 'client_manages_history=true with a brand-new conversation_id',
      should: 'return 200',
      actual: response.status,
      expected: 200,
    });
    assert({
      given: 'client_manages_history=true with a brand-new conversation_id',
      should: 'auto-create the conversations row',
      actual: vi.mocked(conversationRepository.createConversation).mock.calls.length,
      expected: 1,
    });
    const [streamCall] = vi.mocked(streamText).mock.calls;
    const passedMessages = (streamCall[0] as { messages: unknown[] }).messages;
    assert({
      given: 'client_manages_history=true',
      should: 'pass the full client message array to streamText (not just the last message)',
      actual: passedMessages.length,
      expected: fullHistory.length,
    });
  });

  test('client_manages_history: existing conversation owned by caller proceeds without DB history load', async () => {
    vi.mocked(conversationRepository.getConversation).mockResolvedValueOnce({
      id: 'conv-abc',
      userId: 'user-1',
      isActive: true,
      title: null,
      contextId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      isShared: false,
  agentPageId: null, chosenWalletId: null, rev: 0,
  planPageId: null,
      type: 'page',
      lastMessageAt: null,
    });
    const fullHistory = [
      { role: 'user', id: 'h-1', content: 'Turn 1', parts: [{ type: 'text', text: 'Turn 1' }] },
      { role: 'assistant', id: 'h-2', content: 'Reply', parts: [{ type: 'text', text: 'Reply' }] },
      { role: 'user', id: 'h-3', content: 'Turn 2', parts: [{ type: 'text', text: 'Turn 2' }] },
    ];
    const response = await POST(makeRequest({
      ...validBody,
      messages: fullHistory,
      conversation_id: 'conv-abc',
      client_manages_history: true,
    }));
    assert({
      given: 'client_manages_history=true and an existing conversation owned by the caller',
      should: 'return 200',
      actual: response.status,
      expected: 200,
    });
    assert({
      given: 'client_manages_history=true',
      should: 'not call messageRepository.getMessagesForPage (no DB history load)',
      actual: vi.mocked(messageRepository.getMessagesForPage).mock.calls.length,
      expected: 0,
    });
  });

  test('client_manages_history: returns 404 when conversation belongs to a different user', async () => {
    vi.mocked(conversationRepository.getConversation).mockResolvedValueOnce({
      id: 'conv-other',
      userId: 'other-user',
      isActive: true,
      title: null,
      contextId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      isShared: false,
  agentPageId: null, chosenWalletId: null, rev: 0,
  planPageId: null,
      type: 'page',
      lastMessageAt: null,
    });
    const response = await POST(makeRequest({
      ...validBody,
      conversation_id: 'conv-other',
      client_manages_history: true,
    }));
    assert({
      given: 'client_manages_history=true but conversation_id belongs to a different user',
      should: 'return 404',
      actual: response.status,
      expected: 404,
    });
  });

  test('client_manages_history: returns 404 when conversation row is inactive (soft-deleted)', async () => {
    vi.mocked(conversationRepository.getConversation).mockResolvedValueOnce({
      id: 'conv-deleted',
      userId: 'user-1',
      isActive: false,
      title: null,
      contextId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      isShared: false,
  agentPageId: null, chosenWalletId: null, rev: 0,
  planPageId: null,
      type: 'page',
      lastMessageAt: null,
    });
    const response = await POST(makeRequest({
      ...validBody,
      conversation_id: 'conv-deleted',
      client_manages_history: true,
    }));
    assert({
      given: 'client_manages_history=true and the conversation row exists but isActive=false',
      should: 'return 404, matching the normal thread-mode behaviour for inactive conversations',
      actual: response.status,
      expected: 404,
    });
  });

  test('client_manages_history: returns 404 when TOCTOU race means create was won by another user', async () => {
    // First read: null (our request sees no row)
    // After createConversation, second read: owned by a different user (race lost)
    vi.mocked(conversationRepository.getConversation)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'race-uuid',
        userId: 'other-user',
        isActive: true,
        title: null,
        contextId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        isShared: false,
  agentPageId: null, chosenWalletId: null, rev: 0,
  planPageId: null,
        type: 'page',
        lastMessageAt: null,
      });
    const response = await POST(makeRequest({
      ...validBody,
      conversation_id: 'race-uuid',
      client_manages_history: true,
    }));
    assert({
      given: 'a TOCTOU race where another user\'s insert won before the ownership re-read',
      should: 'return 404 rather than silently appending messages to the wrong conversation',
      actual: response.status,
      expected: 404,
    });
  });

  test('tool call persistence: saves tool calls and results from steps with assistant message', async () => {
    vi.mocked(streamText).mockImplementationOnce((() => ({
      totalUsage: Promise.resolve({ inputTokens: 5, outputTokens: 10 }),
      steps: Promise.resolve([
        {
          toolCalls: [{ toolCallId: 'call-1', toolName: 'read_page', input: { pageId: 'p-1' } }],
          toolResults: [{ toolCallId: 'call-1', toolName: 'read_page', output: 'page content' }],
        },
      ]),
      toUIMessageStream: async function* () {
        yield { type: 'start' };
        yield { type: 'text-delta', id: 't1', delta: 'Result text' };
        yield { type: 'finish' };
      },
    })) as unknown as typeof streamText);

    // conversation_id supplied: persistence is what this test is about, and a
    // stateless call deliberately writes nothing (#2414).
    const response = await POST(makeRequest({ ...validBody, conversation_id: 'conv-abc' }));
    await response.text();

    const saveCalls = vi.mocked(messageRepository.savePageMessage).mock.calls;
    const assistantSave = saveCalls.find((c) => c[0].role === 'assistant');
    assert({
      given: 'a stream with a step containing tool calls and results',
      should: 'save the assistant message with toolCalls and toolResults populated',
      actual: {
        hasToolCalls: Array.isArray(assistantSave?.[0]?.toolCalls) && (assistantSave![0].toolCalls as unknown[]).length > 0,
        hasToolResults: Array.isArray(assistantSave?.[0]?.toolResults) && (assistantSave![0].toolResults as unknown[]).length > 0,
      },
      expected: { hasToolCalls: true, hasToolResults: true },
    });
  });

  test('cross-turn vision guard: read_page degrades a stale visual_content_delivered result when the requested model lacks vision', async () => {
    // The guard reads the same capability source as the tool context.
    vi.mocked(getToolMediaCapabilities).mockReturnValueOnce({ hasVision: false, hasPdfInput: false, hasToolResultMedia: true });
    vi.mocked(streamText).mockImplementationOnce((() => ({
      totalUsage: Promise.resolve({ inputTokens: 5, outputTokens: 10 }),
      steps: Promise.resolve([]),
      toUIMessageStream: async function* () {
        yield { type: 'start' };
        yield { type: 'finish' };
      },
    })) as unknown as typeof streamText);

    await POST(makeRequest(validBody));

    const toolsArg = vi.mocked(streamText).mock.calls[0]?.[0]?.tools as
      | Record<string, { toModelOutput?: (args: { output: unknown }) => unknown }>
      | undefined;
    const readPageTool = toolsArg?.read_page;
    const visualDeliveredOutput = {
      success: true,
      type: 'visual_content_delivered',
      pageId: 'page-1',
      title: 'diagram.png',
      mimeType: 'image/jpeg',
      originalMimeType: 'image/png',
      message: 'Delivered visual content: "diagram.png" (image/jpeg)',
      imageBase64: 'ZmFrZS1iYXNlNjQ=',
      sizeBytes: 1234,
      metadata: { processingStatus: 'visual', originalFileName: 'diagram.png', presetUsed: 'ai-vision' },
    };

    const modelOutput = readPageTool!.toModelOutput!({ output: visualDeliveredOutput }) as { type: string; value: Record<string, unknown> };
    assert({
      given: 'a request whose resolved model lacks vision and a stale visual_content_delivered read_page result',
      should: 'degrade to visual_content_metadata rather than re-embedding the image bytes',
      actual: { type: modelOutput.type, innerType: modelOutput.value.type, containsBase64: JSON.stringify(modelOutput).includes(visualDeliveredOutput.imageBase64) },
      expected: { type: 'json', innerType: 'visual_content_metadata', containsBase64: false },
    });
  });

  test('tool call persistence: no tool calls in steps means no toolCalls persisted', async () => {
    vi.mocked(streamText).mockImplementationOnce((() => ({
      totalUsage: Promise.resolve({ inputTokens: 5, outputTokens: 10 }),
      steps: Promise.resolve([
        { toolCalls: [], toolResults: [] },
      ]),
      toUIMessageStream: async function* () {
        yield { type: 'start' };
        yield { type: 'text-delta', id: 't1', delta: 'Just text' };
        yield { type: 'finish' };
      },
    })) as unknown as typeof streamText);

    // conversation_id supplied so the assistant row is actually written —
    // otherwise "saved without toolCalls" would pass on a save that never
    // happened (#2414).
    const response = await POST(makeRequest({ ...validBody, conversation_id: 'conv-abc' }));
    await response.text();

    const saveCalls = vi.mocked(messageRepository.savePageMessage).mock.calls;
    const assistantSave = saveCalls.find((c) => c[0].role === 'assistant');
    assert({
      given: 'a stream with steps but no tool calls',
      should: 'save the assistant message, with no toolCalls or toolResults on it',
      actual: {
        saved: assistantSave !== undefined,
        toolCalls: assistantSave?.[0]?.toolCalls,
        toolResults: assistantSave?.[0]?.toolResults,
      },
      expected: { saved: true, toolCalls: undefined, toolResults: undefined },
    });
  });

  test('tool call persistence: saves tool-only turn when no text but steps have tool calls', async () => {
    vi.mocked(streamText).mockImplementationOnce((() => ({
      totalUsage: Promise.resolve({ inputTokens: 5, outputTokens: 3 }),
      steps: Promise.resolve([
        {
          toolCalls: [{ toolCallId: 'call-only', toolName: 'create_page', input: { title: 'New' } }],
          toolResults: [{ toolCallId: 'call-only', toolName: 'create_page', output: { id: 'p-2' } }],
        },
      ]),
      toUIMessageStream: async function* () {
        yield { type: 'start' };
        // No text-delta — tool-only turn
        yield { type: 'finish' };
      },
    })) as unknown as typeof streamText);

    const response = await POST(makeRequest({ ...validBody, conversation_id: 'conv-abc' }));
    await response.text();

    const saveCalls = vi.mocked(messageRepository.savePageMessage).mock.calls;
    const assistantSave = saveCalls.find((c) => c[0].role === 'assistant');
    assert({
      given: 'a tool-only turn with no text output but steps containing tool calls',
      should: 'save the assistant message with tool calls persisted',
      actual: {
        saved: assistantSave !== undefined,
        hasToolCalls: Array.isArray(assistantSave?.[0]?.toolCalls) && (assistantSave![0].toolCalls as unknown[]).length > 0,
      },
      expected: { saved: true, hasToolCalls: true },
    });
  });

  // --- Credit-hold leak regressions (audit findings L6, L7) ---

  test('a blocklisted attachment refused at user-message persistence returns the neutral 422, not a 500', async () => {
    vi.mocked(canConsumeAI).mockResolvedValueOnce({ allowed: true, reason: 'unlimited', holdId: 'hold-blocked' });
    vi.mocked(messageRepository.savePageMessage).mockRejectedValueOnce(new ContentBlockedError('ab'.repeat(32)));

    const response = await POST(makeRequest({ ...validBody, conversation_id: 'conv-abc' }));

    assert({
      given: 'a user message whose attachment is on the content blocklist',
      should: 'return 422 with the neutral message, release the hold, and never call the model',
      actual: {
        status: response.status,
        body: await response.json(),
        releasedHoldId: vi.mocked(releaseHold).mock.calls[0]?.[0],
        streamTextCalls: vi.mocked(streamText).mock.calls.length,
      },
      expected: {
        status: 422,
        body: { error: "This file can't be uploaded" },
        releasedHoldId: 'hold-blocked',
        streamTextCalls: 0,
      },
    });
  });

  test('L6: a pre-stream setup throw releases the hold and never reaches the model', async () => {
    vi.mocked(canConsumeAI).mockResolvedValueOnce({ allowed: true, reason: 'unlimited', holdId: 'hold-setup' });
    // Persisting the user message is the last awaited setup step before streamText. A failure
    // here must NOT strand the gate's hold + in-flight slot until TTL.
    vi.mocked(messageRepository.savePageMessage).mockRejectedValueOnce(new Error('db write failed'));

    // Thread mode: only a durable call persists the user message at all, so
    // that save is the setup step this leak regression can throw from (#2414).
    const response = await POST(makeRequest({ ...validBody, conversation_id: 'conv-abc' }));

    assert({
      given: 'a throw during pre-stream setup (user-message persistence) after the hold is placed',
      should: 'return 500, release the hold exactly once, never call streamText, and never settle usage',
      actual: {
        status: response.status,
        releaseCalls: vi.mocked(releaseHold).mock.calls.length,
        releasedHoldId: vi.mocked(releaseHold).mock.calls[0]?.[0],
        streamTextCalls: vi.mocked(streamText).mock.calls.length,
        trackUsageCalls: vi.mocked(AIMonitoring.trackUsage).mock.calls.length,
      },
      expected: {
        status: 500,
        releaseCalls: 1,
        releasedHoldId: 'hold-setup',
        streamTextCalls: 0,
        trackUsageCalls: 0,
      },
    });
  });

  test('L6: a successful stream hands the hold off — the setup finally does not release it', async () => {
    vi.mocked(canConsumeAI).mockResolvedValueOnce({ allowed: true, reason: 'unlimited', holdId: 'hold-ok' });

    const response = await POST(makeRequest(validBody));
    await response.text();

    assert({
      given: 'a request that reaches the streaming Response',
      should: 'hand the hold to the stream lifecycle (settle billed it) and not double-release in finally',
      actual: {
        status: response.status,
        releaseCalls: vi.mocked(releaseHold).mock.calls.length,
        trackUsageHoldId: vi.mocked(AIMonitoring.trackUsage).mock.calls[0]?.[0]?.holdId,
      },
      expected: { status: 200, releaseCalls: 0, trackUsageHoldId: 'hold-ok' },
    });
  });

  test('L7: a mid-stream (non-abort) error settles partial usage as a failure before releasing', async () => {
    vi.mocked(canConsumeAI).mockResolvedValueOnce({ allowed: true, reason: 'unlimited', holdId: 'hold-l7' });
    vi.mocked(streamText).mockImplementationOnce((() => ({
      // Partial spend the provider already burned before the error.
      totalUsage: Promise.resolve({ inputTokens: 12, outputTokens: 4 }),
      steps: Promise.resolve([]),
      toUIMessageStream: async function* () {
        yield { type: 'start' };
        yield { type: 'text-delta', id: 't1', delta: 'Half a thought' };
        // A genuine provider error mid-stream (NOT a consumer abort).
        throw new Error('provider exploded mid-stream');
      },
    })) as unknown as typeof streamText);

    const response = await POST(makeRequest(validBody));
    // The route propagates the error via controller.error after settling; draining throws.
    await response.text().catch(() => undefined);

    const calls = vi.mocked(AIMonitoring.trackUsage).mock.calls;
    assert({
      given: 'a provider error mid-stream after tokens were burned',
      should: 'bill the partial usage once as a failed run (success=false, errored) with the holdId, and NOT release the hold (settle consumes it)',
      actual: {
        trackUsageCalls: calls.length,
        holdId: calls[0]?.[0]?.holdId,
        success: calls[0]?.[0]?.success,
        inputTokens: calls[0]?.[0]?.inputTokens,
        errored: (calls[0]?.[0]?.metadata as Record<string, unknown> | undefined)?.errored,
        releaseCalls: vi.mocked(releaseHold).mock.calls.length,
      },
      expected: {
        trackUsageCalls: 1,
        holdId: 'hold-l7',
        success: false,
        inputTokens: 12,
        errored: true,
        releaseCalls: 0,
      },
    });
  });

  test('L7: a mid-stream error with no burned usage releases the hold without billing', async () => {
    vi.mocked(canConsumeAI).mockResolvedValueOnce({ allowed: true, reason: 'unlimited', holdId: 'hold-empty' });
    vi.mocked(streamText).mockImplementationOnce((() => ({
      // No usage/steps ever materialised before the failure.
      totalUsage: Promise.reject(new Error('no usage')),
      steps: Promise.reject(new Error('no steps')),
      toUIMessageStream: async function* () {
        throw new Error('failed before any output');
      },
    })) as unknown as typeof streamText);

    const response = await POST(makeRequest(validBody));
    await response.text().catch(() => undefined);

    assert({
      given: 'a mid-stream error before any tokens were burned',
      should: 'release the hold once with its id and record no usage',
      actual: {
        releaseCalls: vi.mocked(releaseHold).mock.calls.length,
        releasedHoldId: vi.mocked(releaseHold).mock.calls[0]?.[0],
        trackUsageCalls: vi.mocked(AIMonitoring.trackUsage).mock.calls.length,
      },
      expected: { releaseCalls: 1, releasedHoldId: 'hold-empty', trackUsageCalls: 0 },
    });
  });

  test('L7: streamed text with no token counts releases the hold instead of settling a $0 row', async () => {
    // Codex P1: a partial-output error where text was emitted but the usage/steps promises
    // reject leaves NO billable token counts. Settling here would record a misleading $0 usage
    // row (trackUsage skips consumeCredits for a failed run with totalTokens===0) — so the
    // disposition must be a plain release, NOT settle-partial, even though text streamed.
    vi.mocked(canConsumeAI).mockResolvedValueOnce({ allowed: true, reason: 'unlimited', holdId: 'hold-textonly' });
    vi.mocked(streamText).mockImplementationOnce((() => ({
      totalUsage: Promise.reject(new Error('usage unavailable')),
      steps: Promise.reject(new Error('steps unavailable')),
      toUIMessageStream: async function* () {
        yield { type: 'start' };
        yield { type: 'text-delta', id: 't1', delta: 'A partial answer with no accounting' };
        throw new Error('provider dropped after partial text');
      },
    })) as unknown as typeof streamText);

    const response = await POST(makeRequest(validBody));
    await response.text().catch(() => undefined);

    assert({
      given: 'a mid-stream error after streaming text but with no recoverable token counts',
      should: 'release the hold once and NOT call trackUsage (no misleading $0 settle)',
      actual: {
        releaseCalls: vi.mocked(releaseHold).mock.calls.length,
        releasedHoldId: vi.mocked(releaseHold).mock.calls[0]?.[0],
        trackUsageCalls: vi.mocked(AIMonitoring.trackUsage).mock.calls.length,
      },
      expected: { releaseCalls: 1, releasedHoldId: 'hold-textonly', trackUsageCalls: 0 },
    });
  });

  test('L6: the setup-phase hold release is awaited before the 500 returns (not fire-and-forget)', async () => {
    // Codex P2: the setup-error path returns a plain JSON 500 with no stream keeping the
    // runtime alive, so the release must be awaited — a fire-and-forget release could be
    // abandoned if a serverless runtime freezes after the response. We prove the await by
    // resolving releaseHold only after a deferred tick and asserting it has settled by the
    // time POST resolves.
    vi.mocked(canConsumeAI).mockResolvedValueOnce({ allowed: true, reason: 'unlimited', holdId: 'hold-awaited' });
    vi.mocked(messageRepository.savePageMessage).mockRejectedValueOnce(new Error('db write failed'));
    let released = false;
    vi.mocked(releaseHold).mockImplementationOnce(
      () => new Promise<void>((resolve) => setTimeout(() => { released = true; resolve(); }, 0)),
    );

    // Thread mode for the same reason as the test above: the stateless path
    // never reaches savePageMessage (#2414).
    const response = await POST(makeRequest({ ...validBody, conversation_id: 'conv-abc' }));

    assert({
      given: 'a pre-stream setup failure whose hold release resolves on a later tick',
      should: 'await the release so it has completed by the time the 500 response is returned',
      actual: { status: response.status, released },
      expected: { status: 500, released: true },
    });
  });

  test('mention notifications: omits mentionNotify for private conversations (isShared=false)', async () => {
    vi.mocked(conversationRepository.getConversation).mockResolvedValueOnce({
      id: 'conv-private',
      userId: 'user-1',
      isActive: true,
      title: null,
      contextId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      isShared: false,
  agentPageId: null, chosenWalletId: null, rev: 0,
  planPageId: null,
      type: 'page',
      lastMessageAt: null,
    });
    const response = await POST(makeRequest({ ...validBody, conversation_id: 'conv-private' }));
    await response.text();

    const saveCalls = vi.mocked(messageRepository.savePageMessage).mock.calls;
    const assistantSave = saveCalls.find((c) => c[0].role === 'assistant');
    assert({
      given: 'an assistant message in a private conversation (isShared=false)',
      should: 'not include mentionNotify in the saveMessageToDatabase call',
      actual: assistantSave?.[0]?.mentionNotify,
      expected: undefined,
    });
  });

  test('mention notifications: includes mentionNotify for shared conversations (isShared=true)', async () => {
    vi.mocked(conversationRepository.getConversation).mockResolvedValueOnce({
      id: 'conv-shared',
      userId: 'user-1',
      isActive: true,
      title: null,
      contextId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      isShared: true,
  agentPageId: null, chosenWalletId: null, rev: 0,
  planPageId: null,
      type: 'page',
      lastMessageAt: null,
    });
    const response = await POST(makeRequest({ ...validBody, conversation_id: 'conv-shared' }));
    await response.text();

    const saveCalls = vi.mocked(messageRepository.savePageMessage).mock.calls;
    const assistantSave = saveCalls.find((c) => c[0].role === 'assistant');
    assert({
      given: 'an assistant message in a shared conversation (isShared=true)',
      should: 'include mentionNotify in the saveMessageToDatabase call',
      actual: typeof assistantSave?.[0]?.mentionNotify,
      expected: 'object',
    });
  });
});
