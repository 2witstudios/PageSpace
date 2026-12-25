import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { CHAT_MAX_BODY_BYTES } from '../chat-body-limit';

// What comes before a turn, for every caller: the browser session header, authentication, the body limit, and reading
// what the turn asks for. The page turn itself has its own suites.

const runPageChatTurn = vi.fn(async (_ctx: unknown) => new Response('page', { status: 200 }));
const authenticateRequestWithOptions = vi.fn(async (_req: Request, _opts: unknown): Promise<unknown> => null);

vi.mock('../page-chat-turn', () => ({ runPageChatTurn: (ctx: unknown) => runPageChatTurn(ctx) }));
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
});

describe('handleChatTurn', () => {
  it('hands the turn to the page strategy as it was sent', async () => {
    const body = { messages: [USER], chatId: 'page-1', conversationId: 'conv-1' };
    const res = await handle(post(body));

    expect(await res.text()).toBe('page');
    expect(runPageChatTurn.mock.calls[0][0]).toMatchObject({ body, browserSessionId: 'browser-abc123' });
  });

  it('rejects a missing browser-session header before authenticating', async () => {
    const res = await handle(new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }));
    expect(res.status).toBe(400);
    expect(authenticateRequestWithOptions).not.toHaveBeenCalled();
  });

  it('admits a session, with the CSRF check, and a key', async () => {
    await handle(post({ messages: [USER], chatId: 'page-1' }));
    expect(authenticateRequestWithOptions.mock.calls[0][1]).toEqual({
      allow: ['session', 'mcp'],
      requireCSRF: true,
    });
  });

  it('rejects an oversized body before parsing, with the typed 413', async () => {
    const res = await handle(new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-browser-session-id': 'browser-abc123',
        'content-length': String(CHAT_MAX_BODY_BYTES + 1),
      },
      body: '{}',
    }));
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: 'chat_body_too_large' });
    expect(runPageChatTurn).not.toHaveBeenCalled();
  });

  it('answers an unparseable body with the 500 it has always had', async () => {
    const req = new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-browser-session-id': 'browser-abc123' },
      body: 'not json at all',
    });

    const res = await handle(req);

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

    const res = await handle(req);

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

    const res = await handle(req);

    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: 'chat_body_too_large' });
  });

  it('given an unlengthed body that runs past the limit, should stop reading at the limit and answer the typed 413', async () => {
    const req = new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-browser-session-id': 'browser-abc123' },
      body: 'x'.repeat(CHAT_MAX_BODY_BYTES + 1),
    });

    const res = await handle(req);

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

    const res = await handle(req);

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

    const res = await handle(req);

    expect(res.status).toBe(500);
  });
});

// CHAT-2 — the turn is resolved ONCE, here, before the page turn runs.
describe('handleChatTurn — the turn intent (CHAT-2)', () => {
  it('given a legacy messages[] body, should hand the strategy the intent for its last message', async () => {
    await handle(post({ chatId: 'page-1', messages: [{ id: 'old', role: 'user', parts: [] }, USER] }));

    expect(runPageChatTurn.mock.calls[0][0]).toMatchObject({
      intent: { kind: 'user_message', message: { id: 'u1' } },
    });
  });

  it('given a turn body, should hand the strategy that intent', async () => {
    await handle(post({ chatId: 'page-1', conversationId: 'c', turn: { kind: 'regenerate', userMessageId: 'u7' } }));

    expect(runPageChatTurn.mock.calls[0][0]).toMatchObject({
      intent: { kind: 'regenerate', userMessageId: 'u7' },
    });
  });

  it('given no usable turn, should answer 400 "invalid turn" before the turn runs', async () => {
    const res = await handle(post({ chatId: 'page-1', messages: [] }));

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid turn' });
    expect(runPageChatTurn).not.toHaveBeenCalled();
  });

  it('given a malformed turn, should answer 400 even when compat messages[] would have been valid', async () => {
    const res = await handle(post({ chatId: 'page-1', turn: { kind: 'regenerate' }, messages: [USER] }));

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

    void handle(post({ messages: [USER] }));
    await vi.advanceTimersByTimeAsync(10_000);

    expect(loggers.ai.warn).toHaveBeenCalledWith(
      'AI turn slow: no first token yet',
      expect.objectContaining({ lastPhase: 'received', waitingOn: 'preflight' }),
    );
  });

  it('given authentication fails, should still end the turn with a timing record', async () => {
    authenticateRequestWithOptions.mockResolvedValue({ error: new Response(null, { status: 401 }) });

    const res = await handle(post({ messages: [USER] }));

    expect(res.status).toBe(401);
    expect(endedLine('debug')?.[1]).toMatchObject({ outcome: 'no_generation', lastPhase: 'received' });
  });

  it('given the strategy answers a 500, should end the turn as an error', async () => {
    runPageChatTurn.mockResolvedValueOnce(new Response('boom', { status: 500 }));

    const res = await handle(post({ chatId: 'page-1', messages: [USER] }));

    expect(res.status).toBe(500);
    expect(endedLine('warn')?.[1]).toMatchObject({ outcome: 'error', lastPhase: 'authenticated' });
  });

  it('given the strategy throws, should end the turn as an error and rethrow the original error', async () => {
    const failure = new Error('strategy blew up');
    runPageChatTurn.mockRejectedValueOnce(failure);

    await expect(handle(post({ messages: [USER] }))).rejects.toBe(failure);
    expect(endedLine('warn')?.[1]).toMatchObject({ outcome: 'error' });
  });

  it('given the strategy refuses the turn quickly, should end it quietly as no generation', async () => {
    runPageChatTurn.mockResolvedValueOnce(new Response('nope', { status: 403 }));

    await handle(post({ chatId: 'page-1', messages: [USER] }));

    expect(endedLine('debug')?.[1]).toMatchObject({ outcome: 'no_generation' });
    expect(endedLine('warn')).toBeUndefined();
  });
});

describe('a message that was queued', () => {
  const queued = (queuedBy: string) => ({ ...USER, metadata: { queuedBy } });
  const body = { chatId: 'page-1', conversationId: 'conv-1' };

  it('is refused when the session belongs to someone else, whichever shape carries it', async () => {
    for (const turn of [{ turn: { kind: 'user_message' }, messages: [queued('user-2')] }, { turn: { kind: 'user_message', message: queued('user-2') } }, { messages: [queued('user-2')] }]) {
      expect((await handle(post({ ...body, ...turn }))).status).toBe(409);
    }
    expect(runPageChatTurn).not.toHaveBeenCalled();
  });

  it('runs for the person who queued it', async () => {
    const res = await handle(post({ ...body, turn: { kind: 'user_message' }, messages: [queued('user-1')] }));
    expect(res.status).toBe(200);
    expect(runPageChatTurn).toHaveBeenCalledTimes(1);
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
        const res = await handle(post({ chatId: 'page-1', conversationId: 'conv-1', ...turn }));
        expect(res.status).toBe(200);
        expect(runPageChatTurn.mock.calls[0][0]).toMatchObject({ intent: { kind: 'user_message', message } });
      }
    }
  });

  it('leaves the turns that carry no new message alone', async () => {
    for (const turn of [{ kind: 'regenerate', userMessageId: 'm1' }, { kind: 'tool_answer', assistantMessageId: 'a1', results: [{ toolCallId: 't', output: 'yes' }] }]) {
      expect((await handle(post({ chatId: 'page-1', conversationId: 'conv-1', turn }))).status).toBe(200);
    }
  });
});
