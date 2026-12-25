import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { CHAT_MAX_BODY_BYTES } from '../chat-body-limit';

// ============================================================================
// The shared chat-pipeline entry — epic "Agent-Session Single Source of Truth",
// Phase 5 (chat route consolidation).
//
// One handler now stands behind BOTH public chat URLs and picks the page-agent
// or global-assistant strategy from the CONVERSATION rather than from the URL.
// This suite pins the decision itself — the two strategies are exercised in
// full by the existing route suites, which pass unchanged, so what is worth
// asserting here is only what is new:
//
//   * the global URL runs the global strategy, except for a chat on the
//     person's own Imago page, which is a page turn;
//   * `/api/ai/chat` with a `chatId` always runs the page strategy, with NO
//     extra conversation read (unchanged);
//   * `/api/ai/chat` with no `chatId` but a conversation that resolves to a
//     global-assistant thread runs the GLOBAL strategy — the widening that lets
//     server dispatch stop branching on `agentPageId`;
//   * that widening is not a door for MCP tokens, which have never been able to
//     drive the global assistant;
//   * everything else with no `chatId` still falls through to the page
//     strategy's own "chatId is required" 400.
// ============================================================================

const runPageChatTurn = vi.fn(async (_ctx: unknown) => new Response('page', { status: 200 }));
const runGlobalChatTurn = vi.fn(async (_ctx: unknown) => new Response('global', { status: 200 }));
const getConversation = vi.fn(async (_id: string): Promise<unknown> => null);
const findOwnImagoHomeDriveId = vi.fn(async (_userId: string, _pageId: string): Promise<string | null> => null);
const authenticateRequestWithOptions = vi.fn(async (_req: Request, _opts: unknown): Promise<unknown> => null);

vi.mock('../page-chat-turn', () => ({ runPageChatTurn: (ctx: unknown) => runPageChatTurn(ctx) }));
vi.mock('../global-chat-turn', () => ({ runGlobalChatTurn: (ctx: unknown) => runGlobalChatTurn(ctx) }));
vi.mock('@/lib/repositories/conversation-repository', () => ({
  conversationRepository: { getConversation: (id: string) => getConversation(id) },
}));
vi.mock('@/lib/ai/core/imago-agent-context', () => ({
  findOwnImagoHomeDriveId: (userId: string, pageId: string) => findOwnImagoHomeDriveId(userId, pageId),
}));
vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: (req: Request, opts: unknown) => authenticateRequestWithOptions(req, opts),
  isAuthError: (r: unknown) => !!r && typeof r === 'object' && 'error' in (r as object),
  isMCPAuthResult: (r: unknown) =>
    !!r && typeof r === 'object' && !('error' in (r as object)) &&
    (r as { tokenType?: string }).tokenType === 'mcp',
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/monitoring/ai-monitoring', () => ({
  AIMonitoring: { trackUsage: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock('@pagespace/lib/logging/logger-config', () => {
  const silent = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() };
  return { loggers: { ai: silent, api: silent } };
});

const USER = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] };
const SESSION_AUTH = { userId: 'user-1', role: 'user', tokenType: 'session' };
const MCP_AUTH = { userId: 'user-1', role: 'user', tokenType: 'mcp', tokenId: 't1', allowedDriveIds: [] };

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/api/ai/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-browser-session-id': 'browser-abc123', ...headers },
    body: JSON.stringify(body),
  });
}

async function handle(...args: Parameters<typeof import('../handle-chat-turn').handleChatTurn>) {
  const { handleChatTurn } = await import('../handle-chat-turn');
  return handleChatTurn(...args);
}

beforeEach(() => {
  vi.clearAllMocks();
  authenticateRequestWithOptions.mockResolvedValue(SESSION_AUTH);
  getConversation.mockResolvedValue(null);
  findOwnImagoHomeDriveId.mockImplementation(async (userId, pageId) => (userId === 'user-1' && pageId === 'my-imago' ? 'my-home' : null));
});

describe('handleChatTurn — one entry, conversation-keyed strategy', () => {
  it('runs the global strategy on the global URL, and passes the [id] segment through', async () => {
    const res = await handle(post({ messages: [USER] }), {
      surface: 'global-messages',
      urlConversationId: 'conv-from-url',
    });

    expect(await res.text()).toBe('global');
    expect(runPageChatTurn).not.toHaveBeenCalled();
    expect(runGlobalChatTurn.mock.calls[0][0]).toMatchObject({
      urlConversationId: 'conv-from-url',
      browserSessionId: 'browser-abc123',
    });
  });

  describe('a chat on an Imago page that arrives by the global URL', () => {
    const MINE = { id: 'conv-1', type: 'page', contextId: 'my-imago', userId: 'user-1', isActive: true };
    const send = (body: Record<string, unknown> = {}, urlConversationId = 'conv-1') =>
      handle(post({ messages: [USER], ...body }), { surface: 'global-messages', urlConversationId });

    it('runs the page strategy with the translated body, and nothing only the page URL reads', async () => {
      getConversation.mockResolvedValue(MINE);
      const carried = {
        contextRef: { routeType: 'drive', driveId: 'd1' }, presentation: { host: 'x' }, isReadOnly: true,
        webSearchEnabled: true, imageGenEnabled: false, showPageTree: true, mcpTools: [],
      };

      const res = await send({
        ...carried, conversationId: 'conv-1', chatId: 'another-page', pageContext: { pageId: 'claimed' },
        selectedProvider: 'openai', selectedModel: 'some/model',
      }, 'conv-stale-segment');

      expect(await res.text()).toBe('page');
      expect(runGlobalChatTurn).not.toHaveBeenCalled();
      expect(getConversation).toHaveBeenCalledWith('conv-1');
      const [ctx] = runPageChatTurn.mock.calls[0] as [{ body: unknown; intent: { kind: string }; answerChannelId?: string }];
      expect(ctx.body).toEqual({ ...carried, chatId: 'my-imago', conversationId: 'conv-1' });
      expect(ctx.intent.kind).toBe('user_message');
      expect(ctx.answerChannelId).toBe('user:user-1:global');
    });

    it('finds the chat by the URL when the body names none', async () => {
      getConversation.mockResolvedValue(MINE);
      expect(await (await send()).text()).toBe('page');
      expect((runPageChatTurn.mock.calls[0] as [{ body: unknown }])[0].body).toEqual({ chatId: 'my-imago', conversationId: 'conv-1' });
    });

    it.each([
      ['a global chat', { ...MINE, type: 'global', contextId: null }],
      ['a chat on another page', { ...MINE, contextId: 'my-agent' }],
      ['a chat on someone else\'s Imago page', { ...MINE, contextId: 'their-imago' }],
      ['someone else\'s chat on my Imago page', { ...MINE, userId: 'user-2' }],
      ['an API client thread', { ...MINE, type: 'client', agentPageId: 'my-imago' }],
      ['a deleted chat', { ...MINE, isActive: false }],
      ['no row at all', null],
    ])('never runs the page strategy for %s', async (_label, row) => {
      getConversation.mockResolvedValue(row);
      expect(await (await send()).text()).toBe('global');
      expect(runPageChatTurn).not.toHaveBeenCalled();
    });

    it.each([
      ['the chat', () => { getConversation.mockRejectedValueOnce(new Error('connection reset')); }],
      ['its page', () => { getConversation.mockResolvedValue(MINE); findOwnImagoHomeDriveId.mockRejectedValueOnce(new Error('connection reset')); }],
    ])('runs nothing, and asks to try again, when %s cannot be looked up', async (_label, given) => {
      given();
      const refused = await send();
      expect(refused.status).toBe(503);
      const body = await refused.json();
      expect(body).toMatchObject({ error: 'new_chat_unavailable' });
      expect(JSON.stringify(body)).not.toContain('connection reset');
      expect(runGlobalChatTurn).not.toHaveBeenCalled();
      expect(runPageChatTurn).not.toHaveBeenCalled();
    });

    it('leaves a body with the retired location field to the global strategy', async () => {
      getConversation.mockResolvedValue(MINE);
      expect(await (await send({ locationContext: {} })).text()).toBe('global');
      expect(runPageChatTurn).not.toHaveBeenCalled();
    });
  });

  it('runs the page strategy for a chatId turn, without a conversation lookup', async () => {
    const res = await handle(post({ messages: [USER], chatId: 'page-1', conversationId: 'conv-1' }), {
      surface: 'page-chat',
    });

    expect(await res.text()).toBe('page');
    expect(runGlobalChatTurn).not.toHaveBeenCalled();
    expect(runPageChatTurn.mock.calls[0][0]).not.toHaveProperty('answerChannelId');
    // No extra read on the hot path — the page strategy does its own, once.
    expect(getConversation).not.toHaveBeenCalled();
  });

  it('runs the GLOBAL strategy on /api/ai/chat when the conversation is a global thread', async () => {
    getConversation.mockResolvedValue({ id: 'conv-1', type: 'global', userId: 'user-1' });

    const res = await handle(post({ messages: [USER], conversationId: 'conv-1' }), { surface: 'page-chat' });

    expect(await res.text()).toBe('global');
    expect(getConversation).toHaveBeenCalledWith('conv-1');
    // No URL segment on this surface: the body id is the only source.
    expect(runGlobalChatTurn.mock.calls[0][0]).toMatchObject({ urlConversationId: undefined });
  });

  it('refuses an MCP token that reaches for a global conversation through /api/ai/chat', async () => {
    getConversation.mockResolvedValue({ id: 'conv-1', type: 'global', userId: 'user-1' });
    authenticateRequestWithOptions
      .mockResolvedValueOnce(MCP_AUTH) // the page surface admits MCP...
      .mockResolvedValueOnce({ error: new Response('nope', { status: 401 }) }); // ...the global strategy does not

    const res = await handle(post({ messages: [USER], conversationId: 'conv-1' }), { surface: 'page-chat' });

    expect(res.status).toBe(401);
    expect(runGlobalChatTurn).not.toHaveBeenCalled();
    expect(runPageChatTurn).not.toHaveBeenCalled();
    // The refusal is the session-only options answering, not a bespoke error.
    expect(authenticateRequestWithOptions.mock.calls[1][1]).toEqual({
      allow: ['session'],
      requireCSRF: true,
    });
  });

  it.each([
    ['a page conversation', { id: 'c', type: 'page', contextId: 'page-1' }],
    ['an API client thread', { id: 'c', type: 'client', agentPageId: 'page-1' }],
    ['no row at all', null],
  ])('leaves a chatId-less turn on the page strategy for %s', async (_label, row) => {
    getConversation.mockResolvedValue(row);

    const res = await handle(post({ messages: [USER], conversationId: 'conv-1' }), { surface: 'page-chat' });

    expect(await res.text()).toBe('page');
    expect(runGlobalChatTurn).not.toHaveBeenCalled();
  });

  describe('a turn on /api/ai/chat that names no page, for a chat on an Imago page', () => {
    const MINE = { id: 'conv-1', type: 'page', contextId: 'my-imago', userId: 'user-1', isActive: true };
    const send = (extra: Record<string, unknown> = {}) => handle(post({ messages: [USER], conversationId: 'conv-1', ...extra }), { surface: 'page-chat' });
    const pageTurn = () => runPageChatTurn.mock.calls[0][0] as { body: Record<string, unknown>; answerChannelId?: string };

    it('is a page turn there, with the same body and answer channel as by the global URL', async () => {
      getConversation.mockResolvedValue(MINE);
      expect(await (await send({ isReadOnly: true, pageContext: { pageId: 'claimed' } })).text()).toBe('page');
      expect(runGlobalChatTurn).not.toHaveBeenCalled();
      expect(pageTurn().body).toEqual({ isReadOnly: true, chatId: 'my-imago', conversationId: 'conv-1' });
      expect(pageTurn().answerChannelId).toBe('user:user-1:global');
    });

    it('is refused for a key, like a global chat', async () => {
      getConversation.mockResolvedValue(MINE);
      authenticateRequestWithOptions
        .mockResolvedValueOnce(MCP_AUTH)
        .mockResolvedValueOnce({ error: new Response('refused', { status: 401 }) });
      expect((await send()).status).toBe(401);
      expect(runPageChatTurn).not.toHaveBeenCalled();
    });

    it.each([
      ['another page', { ...MINE, contextId: 'my-agent' }],
      ["someone else's Imago page", { ...MINE, contextId: 'their-imago' }],
      ['my Imago page, but someone else\'s chat', { ...MINE, userId: 'user-2' }],
      ['my Imago page, but deleted', { ...MINE, isActive: false }],
    ])('names no page when the chat is on %s, whoever the body claims to be', async (_label, row) => {
      getConversation.mockResolvedValue(row);
      await send({ userId: 'user-2', actingUserId: 'user-2' });
      expect(runGlobalChatTurn).not.toHaveBeenCalled();
      expect(pageTurn().body.chatId).toBeUndefined();
    });

    it('runs nothing, and asks to try again, when the lookup of the page fails', async () => {
      getConversation.mockResolvedValue(MINE);
      findOwnImagoHomeDriveId.mockRejectedValueOnce(new Error('connection reset'));
      const refused = await send();
      expect([refused.status, await refused.json()]).toEqual([503, expect.objectContaining({ error: 'new_chat_unavailable' })]);
      expect(runPageChatTurn).not.toHaveBeenCalled();
    });
  });

  /**
   * SELECTION IS OWNER-SCOPED, so the two branches refuse identically (review
   * finding — MINOR 3).
   *
   * Access was never at stake: `resolveOrCreateConversation` re-enforces owner
   * + type + isActive on its own. What WAS at stake is that someone else's
   * global conversation reached the global strategy and came back
   * `404 "Conversation not found"`, while every other id fell through to
   * `400 "chatId is required"` — so an authenticated caller could tell "this id
   * is an existing global conversation" from everything else. Nothing beyond
   * existence leaked, and cuid2 ids are not enumerable, but this codebase
   * refuses uniformly across "forbidden" and "does not exist" everywhere else
   * it decides anything, and the row is already in hand.
   *
   * Fails on the pre-fix code: it routed to `global`.
   */
  it('leaves ANOTHER user\'s global conversation on the page strategy, so it cannot be distinguished from an unknown id', async () => {
    getConversation.mockResolvedValue({ id: 'conv-1', type: 'global', userId: 'someone-else' });

    const res = await handle(post({ messages: [USER], conversationId: 'conv-1' }), { surface: 'page-chat' });

    // The same answer an id that names nothing gets — see the `null` case above.
    expect(await res.text()).toBe('page');
    expect(runGlobalChatTurn).not.toHaveBeenCalled();
  });

  it('runs nothing, and asks to try again, when the strategy lookup itself fails — never fails open', async () => {
    getConversation.mockRejectedValueOnce(new Error('connection reset'));

    const res = await handle(post({ messages: [USER], conversationId: 'conv-1' }), { surface: 'page-chat' });

    expect([res.status, await res.json()]).toEqual([503, expect.objectContaining({ error: 'new_chat_unavailable' })]);
    expect(runGlobalChatTurn).not.toHaveBeenCalled();
    expect(runPageChatTurn).not.toHaveBeenCalled();
  });

  it('rejects a missing browser-session header before authenticating, on both surfaces', async () => {
    for (const surface of ['page-chat', 'global-messages'] as const) {
      const req = new Request('http://localhost/api/ai/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const res = await handle(req, { surface });
      expect(res.status).toBe(400);
      expect(authenticateRequestWithOptions).not.toHaveBeenCalled();
    }
  });

  it('authenticates each surface with the options that surface has always used', async () => {
    await handle(post({ messages: [USER], chatId: 'page-1' }), { surface: 'page-chat' });
    expect(authenticateRequestWithOptions.mock.calls[0][1]).toEqual({
      allow: ['session', 'mcp'],
      requireCSRF: true,
    });

    vi.clearAllMocks();
    authenticateRequestWithOptions.mockResolvedValue(SESSION_AUTH);
    await handle(post({ messages: [USER] }), { surface: 'global-messages', urlConversationId: 'c' });
    expect(authenticateRequestWithOptions.mock.calls[0][1]).toEqual({
      allow: ['session'],
      requireCSRF: true,
    });
  });

  it('rejects an oversized body before parsing, on both surfaces, with the typed 413', async () => {
    for (const surface of ['page-chat', 'global-messages'] as const) {
      const req = new Request('http://localhost/api/ai/chat', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-browser-session-id': 'browser-abc123',
          'content-length': String(CHAT_MAX_BODY_BYTES + 1),
        },
        body: '{}',
      });
      const res = await handle(req, { surface });
      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({ code: 'chat_body_too_large' });
      expect(runPageChatTurn).not.toHaveBeenCalled();
      expect(runGlobalChatTurn).not.toHaveBeenCalled();
    }
  });

  it('answers an unparseable body with the 500 both routes have always answered', async () => {
    const req = new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-browser-session-id': 'browser-abc123' },
      body: 'not json at all',
    });

    const res = await handle(req, { surface: 'page-chat' });

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to process chat request. Please try again.' });
  });
});

// CHAT-4 — the body limits agree and a truncated body fails LOUDLY.
//
// The production outage: Next cloned the body for middleware, cut it at its 10MB default, and
// handed the route the first ~10MB. `request.json()` threw "Unterminated string in JSON", the
// route answered a generic 500, and the client showed "could not complete" on every follow-up.
// The limits now come from one constant, and a body that arrived cut short is a typed 413.
describe('handleChatTurn — body limits (CHAT-4)', () => {
  it('uses one 32MB limit, the same one next.config hands middleware', () => {
    expect(CHAT_MAX_BODY_BYTES).toBe(32 * 1024 * 1024);
  });

  it('given a body that arrived shorter than its declared content-length, should answer the typed 413, not a 500', async () => {
    const truncated = '{"messages":[{"role":"user","parts":[{"type":"text","text":"aaaa';
    const req = new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-browser-session-id': 'browser-abc123',
        // What the client said it sent — more than arrived.
        'content-length': String(truncated.length + 4096),
      },
      body: truncated,
    });

    const res = await handle(req, { surface: 'page-chat' });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: expect.any(String), code: 'chat_body_too_large' });
    expect(runPageChatTurn).not.toHaveBeenCalled();
  });

  it('given an unlengthed body cut off at the limit (the middleware clone truncation), should answer the typed 413', async () => {
    // Next stops at the last whole chunk under the limit, so what reaches the route is a little
    // SHORT of the limit, never over it.
    const prefix = '{"messages":[{"role":"user","parts":[{"type":"text","text":"';
    const body = prefix + 'a'.repeat(CHAT_MAX_BODY_BYTES - 16 * 1024 - prefix.length);
    const req = new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-browser-session-id': 'browser-abc123' },
      body,
    });

    const res = await handle(req, { surface: 'global-messages', urlConversationId: 'c' });

    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: 'chat_body_too_large' });
    expect(runGlobalChatTurn).not.toHaveBeenCalled();
  });

  it('given an unlengthed body that runs past the limit, should stop reading at the limit and answer the typed 413', async () => {
    const req = new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-browser-session-id': 'browser-abc123' },
      body: 'x'.repeat(CHAT_MAX_BODY_BYTES + 1),
    });

    const res = await handle(req, { surface: 'page-chat' });

    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: 'chat_body_too_large' });
  });

  // Review nit (/code-review on #3070): a read that FAILS (the client aborted, the socket reset)
  // is not a body that arrived cut short, and "remove some attachments" is the wrong advice.
  it('given a body read that errors, should keep the 500 rather than call it too large', async () => {
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('socket reset'));
      },
    });
    const req = new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-browser-session-id': 'browser-abc123', 'content-length': '50000' },
      body: failing,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });

    const res = await handle(req, { surface: 'page-chat' });

    expect(res.status).toBe(500);
  });

  it('given a small malformed body with a truthful length, should keep the 500 (it was not truncated)', async () => {
    const body = '{"messages": [oops]}';
    const req = new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-browser-session-id': 'browser-abc123',
        'content-length': String(body.length),
      },
      body,
    });

    const res = await handle(req, { surface: 'page-chat' });

    expect(res.status).toBe(500);
  });
});

// CHAT-2 — the turn is resolved ONCE, here, before either strategy runs.
describe('handleChatTurn — the turn intent (CHAT-2)', () => {
  it('given a legacy messages[] body, should hand the strategy the intent for its last message', async () => {
    await handle(post({ chatId: 'page-1', messages: [{ id: 'old', role: 'user', parts: [] }, USER] }), {
      surface: 'page-chat',
    });

    expect(runPageChatTurn.mock.calls[0][0]).toMatchObject({
      intent: { kind: 'user_message', message: { id: 'u1' } },
    });
  });

  it('given a turn body, should hand the strategy that intent', async () => {
    await handle(post({ conversationId: 'c', turn: { kind: 'regenerate', userMessageId: 'u7' } }), {
      surface: 'global-messages',
      urlConversationId: 'c',
    });

    expect(runGlobalChatTurn.mock.calls[0][0]).toMatchObject({
      intent: { kind: 'regenerate', userMessageId: 'u7' },
    });
  });

  it.each(['page-chat', 'global-messages'] as const)(
    'given no usable turn on %s, should answer 400 "invalid turn" before any strategy runs',
    async (surface) => {
      const res = await handle(post({ chatId: 'page-1', messages: [] }), { surface, urlConversationId: 'c' });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid turn' });
      expect(runPageChatTurn).not.toHaveBeenCalled();
      expect(runGlobalChatTurn).not.toHaveBeenCalled();
      expect(getConversation).not.toHaveBeenCalled();
    },
  );

  it('given a malformed turn, should answer 400 even when compat messages[] would have been valid', async () => {
    const res = await handle(post({ chatId: 'page-1', turn: { kind: 'regenerate' }, messages: [USER] }), {
      surface: 'page-chat',
    });

    expect(res.status).toBe(400);
    expect(runPageChatTurn).not.toHaveBeenCalled();
  });

  it('resolves the intent for dispatchChatTurn callers too (the internal agent-dispatch hop)', async () => {
    const { dispatchChatTurn } = await import('../handle-chat-turn');

    const res = await dispatchChatTurn({
      request: new Request('http://localhost/api/internal/agent-dispatch', { method: 'POST' }),
      auth: SESSION_AUTH as never,
      browserSessionId: 'agent-dispatch-1',
      body: { chatId: 'page-1', conversationId: 'c', messages: [USER] },
      surface: 'page-chat',
    });

    expect(res.status).toBe(200);
    expect(runPageChatTurn.mock.calls[0][0]).toMatchObject({ intent: { kind: 'user_message', message: { id: 'u1' } } });
  });
});

// Time-to-first-token instrumentation: the turn timer is owned by this entry, so
// what it can see (a stall in auth) and how a turn that never reached the model
// is classified (a failure vs an ordinary refusal) is decided here.
describe('handleChatTurn — turn timing', () => {
  const endedLine = (level: 'warn' | 'debug') =>
    vi.mocked(loggers.ai[level]).mock.calls.find(([message]) => message === 'AI turn ended with no model output');

  afterEach(() => {
    vi.useRealTimers();
  });

  it('given authentication stalls, should warn that the turn is stuck before it was authenticated', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    authenticateRequestWithOptions.mockReturnValue(new Promise(() => {}));

    void handle(post({ messages: [USER] }), { surface: 'page-chat' });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(loggers.ai.warn).toHaveBeenCalledWith(
      'AI turn slow: no first token yet',
      expect.objectContaining({ lastPhase: 'received', waitingOn: 'preflight' }),
    );
  });

  it('given authentication fails, should still end the turn with a timing record', async () => {
    authenticateRequestWithOptions.mockResolvedValue({ error: new Response(null, { status: 401 }) });

    const res = await handle(post({ messages: [USER] }), { surface: 'page-chat' });

    expect(res.status).toBe(401);
    expect(endedLine('debug')?.[1]).toMatchObject({ outcome: 'no_generation', lastPhase: 'received' });
  });

  it('given the strategy answers a 500, should end the turn as an error', async () => {
    runPageChatTurn.mockResolvedValueOnce(new Response('boom', { status: 500 }));

    const res = await handle(post({ chatId: 'page-1', messages: [USER] }), { surface: 'page-chat' });

    expect(res.status).toBe(500);
    expect(endedLine('warn')?.[1]).toMatchObject({ outcome: 'error', lastPhase: 'authenticated' });
  });

  it('given the strategy throws, should end the turn as an error and rethrow the original error', async () => {
    const failure = new Error('strategy blew up');
    runGlobalChatTurn.mockRejectedValueOnce(failure);

    await expect(handle(post({ messages: [USER] }), { surface: 'global-messages' })).rejects.toBe(failure);
    expect(endedLine('warn')?.[1]).toMatchObject({ outcome: 'error' });
  });

  it('given the strategy refuses the turn quickly, should end it quietly as no generation', async () => {
    runPageChatTurn.mockResolvedValueOnce(new Response('nope', { status: 403 }));

    await handle(post({ chatId: 'page-1', messages: [USER] }), { surface: 'page-chat' });

    expect(endedLine('debug')?.[1]).toMatchObject({ outcome: 'no_generation' });
    expect(endedLine('warn')).toBeUndefined();
  });
});

describe('a message that was queued', () => {
  const queued = (queuedBy: string) => ({ ...USER, metadata: { queuedBy } });
  const surfaces = [
    ['page-chat', { chatId: 'page-1', conversationId: 'conv-1' }, runPageChatTurn],
    ['global-messages', {}, runGlobalChatTurn],
  ] as const;

  it.each(surfaces)('is refused on %s when the session belongs to someone else, whichever shape carries it', async (surface, body, run) => {
    for (const turn of [{ turn: { kind: 'user_message' }, messages: [queued('user-2')] }, { turn: { kind: 'user_message', message: queued('user-2') } }, { messages: [queued('user-2')] }]) {
      const res = await handle(post({ ...body, ...turn }), { surface });
      expect(res.status).toBe(409);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it.each(surfaces)('runs on %s for the person who queued it', async (surface, body, run) => {
    const res = await handle(post({ ...body, turn: { kind: 'user_message' }, messages: [queued('user-1')] }), { surface });
    expect(res.status).toBe(200);
    expect(run).toHaveBeenCalledTimes(1);
  });

  // API, SDK, CLI and MCP callers, and tabs opened before messages named their writer.
  it.each([
    ['no metadata', {}],
    ['other metadata', { metadata: { source: 'sdk' } }],
    ['metadata that is not an object', { metadata: 'x' }],
    ['null metadata', { metadata: null }],
    ['a writer that is not an id', { metadata: { queuedBy: 7 } }],
  ])('runs as before when it names no writer: %s', async (_label, extra) => {
    const message = { ...USER, ...extra };
    for (const auth of [SESSION_AUTH, MCP_AUTH]) {
      for (const turn of [{ turn: { kind: 'user_message' }, messages: [message] }, { turn: { kind: 'user_message', message } }, { messages: [message] }]) {
        runPageChatTurn.mockClear();
        authenticateRequestWithOptions.mockResolvedValue(auth);
        const res = await handle(post({ chatId: 'page-1', conversationId: 'conv-1', ...turn }), { surface: 'page-chat' });
        expect(res.status).toBe(200);
        expect(runPageChatTurn.mock.calls[0][0]).toMatchObject({ intent: { kind: 'user_message', message } });
      }
    }
    authenticateRequestWithOptions.mockResolvedValue(SESSION_AUTH);
    expect((await handle(post({ messages: [message] }), { surface: 'global-messages', urlConversationId: 'conv-1' })).status).toBe(200);
  });

  it('leaves the turns that carry no new message alone', async () => {
    for (const turn of [{ kind: 'regenerate', userMessageId: 'm1' }, { kind: 'tool_answer', assistantMessageId: 'a1', results: [{ toolCallId: 't', output: 'yes' }] }]) {
      expect((await handle(post({ chatId: 'page-1', conversationId: 'conv-1', turn }), { surface: 'page-chat' })).status).toBe(200);
    }
  });

  it('checks the turn of a conversation reached without a chatId too', async () => {
    getConversation.mockResolvedValue({ id: 'conv-1', type: 'global', userId: 'user-1' });
    expect((await handle(post({ messages: [queued('user-2')], conversationId: 'conv-1' }), { surface: 'page-chat' })).status).toBe(409);
    expect(runGlobalChatTurn).not.toHaveBeenCalled();
  });
});
