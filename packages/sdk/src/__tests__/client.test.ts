import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AuthenticationError, IncompatibleServerError, NetworkError, TimeoutError, ValidationError } from '../errors.js';
import { defineOperation } from '../registry/define.js';
import { PageSpaceClient, resolveTimeoutMs } from '../client.js';
import type { AuthProvider } from '../auth/provider.js';
import { StaticTokenProvider } from '../auth/static.js';
import type { RetryPolicy } from '../retry.js';

const API_VERSION = '1.0.0';

const getWidget = defineOperation({
  name: 'widgets.get',
  method: 'GET',
  path: '/api/widgets/:widgetId',
  inputSchema: z.object({ widgetId: z.string() }),
  outputSchema: z.object({ id: z.string(), label: z.string() }),
  description: 'Get a widget.',
});

const createWidget = defineOperation({
  name: 'widgets.create',
  method: 'POST',
  path: '/api/widgets',
  inputSchema: z.object({ label: z.string() }),
  outputSchema: z.object({ id: z.string(), label: z.string() }),
  description: 'Create a widget.',
});

function fakeAuth(overrides: Partial<AuthProvider> = {}): AuthProvider {
  return {
    getAccessToken: vi.fn(async () => 'token-1'),
    invalidate: vi.fn(),
    ...overrides,
  };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'X-PageSpace-API-Version': API_VERSION, ...headers },
  });
}

/** A 2xx response that deliberately omits the compatibility header. */
function jsonResponseNoVersionHeader(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

interface MakeClientOptions {
  auth?: AuthProvider;
  fetch: (...args: never[]) => Promise<Response>;
  retryPolicy?: Partial<RetryPolicy>;
  skipVersionCheck?: boolean;
  /**
   * `undefined` means "supply the usual 1000ms"; `null` means OMIT the option
   * entirely. The distinction is load-bearing now that an explicitly-supplied
   * `timeoutMs` outranks an operation's `timeoutMsOverride` — a helper that
   * always passes one cannot exercise the unset case at all, which is how the
   * precedence bug survived: every test here was implicitly an "explicit"
   * caller and none of them noticed the override was unraisable.
   */
  timeoutMs?: number | null;
}

function makeClient(options: MakeClientOptions): PageSpaceClient {
  const timeoutMs = options.timeoutMs === undefined ? 1000 : options.timeoutMs;
  return new PageSpaceClient({
    baseUrl: 'https://pagespace.ai',
    auth: options.auth ?? fakeAuth(),
    jitter: () => 0,
    ...(timeoutMs === null ? {} : { timeoutMs }),
    retryPolicy: options.retryPolicy,
    skipVersionCheck: options.skipVersionCheck,
    fetch: options.fetch as unknown as typeof fetch,
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('PageSpaceClient — invoke pipeline happy path', () => {
  it('validates input, builds the request, attaches the bearer token, and parses the response', async () => {
    const auth = fakeAuth();
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('https://pagespace.ai/api/widgets/w1');
      expect(init.method).toBe('GET');
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer token-1');
      return jsonResponse(200, { id: 'w1', label: 'Widget One' });
    });
    const client = makeClient({ auth, fetch: fetchMock });

    await expect(client.invoke(getWidget, { widgetId: 'w1' })).resolves.toEqual({ id: 'w1', label: 'Widget One' });
    expect(auth.getAccessToken).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('normalizes a trailing slash on baseUrl so the request URL never has a double slash', async () => {
    const auth = fakeAuth();
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe('https://pagespace.ai/api/widgets/w1');
      return jsonResponse(200, { id: 'w1', label: 'Widget One' });
    });
    const client = new PageSpaceClient({
      baseUrl: 'https://pagespace.ai/',
      auth,
      jitter: () => 0,
      timeoutMs: 1000,
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.invoke(getWidget, { widgetId: 'w1' })).resolves.toEqual({ id: 'w1', label: 'Widget One' });
  });

  it('normalizes a pathological run of trailing slashes on baseUrl in linear time (no regex backtracking)', () => {
    const auth = fakeAuth();
    const pathological = `https://pagespace.ai${'/'.repeat(200_000)}`;
    const start = performance.now();
    const client = new PageSpaceClient({
      baseUrl: pathological,
      auth,
      jitter: () => 0,
      timeoutMs: 1000,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    const elapsedMs = performance.now() - start;

    expect(client).toBeInstanceOf(PageSpaceClient);
    expect(elapsedMs).toBeLessThan(500);
  });

  it('rejects with ValidationError before any network call when input fails the schema', async () => {
    const fetchMock = vi.fn();
    const client = makeClient({ fetch: fetchMock });
    const invalidInvoke = client.invoke.bind(client) as (op: typeof getWidget, input: unknown) => Promise<unknown>;

    await expect(invalidInvoke(getWidget, {})).rejects.toBeInstanceOf(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('PageSpaceClient — 401 handling', () => {
  it('invalidates exactly once and retries with a fresh token after a single 401', async () => {
    const getAccessToken = vi.fn().mockResolvedValueOnce('stale-token').mockResolvedValueOnce('fresh-token');
    const auth = fakeAuth({ getAccessToken });
    let call = 0;
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      call += 1;
      if (call === 1) {
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer stale-token');
        return jsonResponse(401, { error: 'expired' });
      }
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer fresh-token');
      return jsonResponse(200, { id: 'w1', label: 'Widget One' });
    });
    const client = makeClient({ auth, fetch: fetchMock });

    await expect(client.invoke(getWidget, { widgetId: 'w1' })).resolves.toEqual({ id: 'w1', label: 'Widget One' });
    expect(auth.invalidate).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('surfaces AuthenticationError with no further loop after a second consecutive 401', async () => {
    const auth = fakeAuth();
    const fetchMock = vi.fn(async () => jsonResponse(401, { error: 'expired' }));
    const client = makeClient({ auth, fetch: fetchMock });

    await expect(client.invoke(getWidget, { widgetId: 'w1' })).rejects.toBeInstanceOf(AuthenticationError);
    expect(auth.invalidate).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // Issue #2464. `/api/auth/mcp-tokens` answers a perfectly live mcp_* key with
  // a 401 that refuses the credential CLASS, not the credential. Retrying a
  // provider that cannot refresh re-sends the identical bearer, and the second
  // pass fails INSIDE the provider — so the provider's error replaced the
  // server's, and a working key was reported dead.
  it('does not invalidate or retry a 401 for a provider that cannot refresh', async () => {
    const auth = fakeAuth({ canRefresh: false });
    const fetchMock = vi.fn(async () => jsonResponse(401, { error: 'MCP tokens are not permitted for this endpoint' }));
    const client = makeClient({ auth, fetch: fetchMock });

    await expect(client.invoke(getWidget, { widgetId: 'w1' })).rejects.toThrow(
      'MCP tokens are not permitted for this endpoint',
    );
    expect(auth.invalidate).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still retries a provider that declares nothing, so pre-canRefresh providers keep their behaviour', async () => {
    const auth = fakeAuth();
    expect(auth.canRefresh).toBeUndefined();
    const fetchMock = vi.fn(async () => jsonResponse(401, { error: 'expired' }));
    const client = makeClient({ auth, fetch: fetchMock });

    await expect(client.invoke(getWidget, { widgetId: 'w1' })).rejects.toBeInstanceOf(AuthenticationError);
    expect(auth.invalidate).toHaveBeenCalledTimes(1);
  });

  // The end-to-end shape of #2464, with the REAL StaticTokenProvider rather
  // than a double: the server's own words must be what reaches the caller.
  it('surfaces the server\'s refusal verbatim through a real StaticTokenProvider', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(401, { error: 'MCP tokens are not permitted for this endpoint' }));
    const client = makeClient({ auth: new StaticTokenProvider('mcp_live_key'), fetch: fetchMock });

    await expect(client.invoke(getWidget, { widgetId: 'w1' })).rejects.toThrow(
      'MCP tokens are not permitted for this endpoint',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('PageSpaceClient — idempotent-only retry matrix', () => {
  it('retries a 5xx on an idempotent (GET) operation until it succeeds', async () => {
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call += 1;
      if (call < 3) return jsonResponse(503, { error: 'unavailable' });
      return jsonResponse(200, { id: 'w1', label: 'Widget One' });
    });
    const client = makeClient({ fetch: fetchMock });

    await expect(client.invoke(getWidget, { widgetId: 'w1' })).resolves.toEqual({ id: 'w1', label: 'Widget One' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('retries a NetworkError on an idempotent (GET) operation', async () => {
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call += 1;
      if (call === 1) throw new Error('ECONNRESET');
      return jsonResponse(200, { id: 'w1', label: 'Widget One' });
    });
    const client = makeClient({ fetch: fetchMock });

    await expect(client.invoke(getWidget, { widgetId: 'w1' })).resolves.toEqual({ id: 'w1', label: 'Widget One' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up after retryPolicy.maxRetries and surfaces the classified error', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(503, { error: 'unavailable' }));
    const client = makeClient({
      fetch: fetchMock,
      retryPolicy: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 10 },
    });

    await expect(client.invoke(getWidget, { widgetId: 'w1' })).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    expect(fetchMock).toHaveBeenCalledTimes(3); // 1 initial attempt + 2 retries
  });

  it('never retries a non-idempotent (POST) operation on a 5xx', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(503, { error: 'unavailable' }));
    const client = makeClient({ fetch: fetchMock });

    await expect(client.invoke(createWidget, { label: 'x' })).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never retries a non-idempotent (POST) operation on a NetworkError', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('ECONNRESET');
    });
    const client = makeClient({ fetch: fetchMock });

    await expect(client.invoke(createWidget, { label: 'x' })).rejects.toBeInstanceOf(NetworkError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('PageSpaceClient — RateLimitError retryAfter', () => {
  it('waits the server-specified retryAfterMs before retrying an idempotent operation', async () => {
    vi.useFakeTimers();
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call += 1;
      if (call === 1) return jsonResponse(429, { error: 'slow down' }, { 'Retry-After': '2' });
      return jsonResponse(200, { id: 'w1', label: 'Widget One' });
    });
    const client = makeClient({ fetch: fetchMock, retryPolicy: { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 5000 } });

    const promise = client.invoke(getWidget, { widgetId: 'w1' });
    await vi.advanceTimersByTimeAsync(2000);
    await expect(promise).resolves.toEqual({ id: 'w1', label: 'Widget One' });
  });

  it('bounds retryAfterMs by the policy max delay', async () => {
    vi.useFakeTimers();
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call += 1;
      if (call === 1) return jsonResponse(429, { error: 'slow down' }, { 'Retry-After': '1000' });
      return jsonResponse(200, { id: 'w1', label: 'Widget One' });
    });
    const client = makeClient({
      fetch: fetchMock,
      retryPolicy: { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 500 },
    });

    const promise = client.invoke(getWidget, { widgetId: 'w1' });
    // Retry-After asked for 1_000_000ms; the policy caps waits at maxDelayMs (500ms).
    await vi.advanceTimersByTimeAsync(500);
    await expect(promise).resolves.toEqual({ id: 'w1', label: 'Widget One' });
  });
});

describe('PageSpaceClient — version handshake (ADR 0001)', () => {
  it('accepts a compatible server header and returns the parsed result', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { id: 'w1', label: 'Widget One' }));
    const client = makeClient({ fetch: fetchMock });

    await expect(client.invoke(getWidget, { widgetId: 'w1' })).resolves.toEqual({ id: 'w1', label: 'Widget One' });
  });

  it('throws IncompatibleServerError when the version header is missing (fail closed)', async () => {
    const fetchMock = vi.fn(async () => jsonResponseNoVersionHeader(200, { id: 'w1', label: 'Widget One' }));
    const client = makeClient({ fetch: fetchMock });

    await expect(client.invoke(getWidget, { widgetId: 'w1' })).rejects.toBeInstanceOf(IncompatibleServerError);
  });

  it('caches a compatible verdict — a later response missing the header is not re-checked', async () => {
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call += 1;
      if (call === 1) return jsonResponse(200, { id: 'w1', label: 'Widget One' });
      return jsonResponseNoVersionHeader(200, { id: 'w2', label: 'Widget Two' });
    });
    const client = makeClient({ fetch: fetchMock });

    await client.invoke(getWidget, { widgetId: 'w1' });
    await expect(client.invoke(getWidget, { widgetId: 'w2' })).resolves.toEqual({ id: 'w2', label: 'Widget Two' });
  });

  it('skips the handshake entirely when skipVersionCheck is true', async () => {
    const fetchMock = vi.fn(async () => jsonResponseNoVersionHeader(200, { id: 'w1', label: 'Widget One' }));
    const client = makeClient({ fetch: fetchMock, skipVersionCheck: true });

    await expect(client.invoke(getWidget, { widgetId: 'w1' })).resolves.toEqual({ id: 'w1', label: 'Widget One' });
  });
});

/**
 * TIMEOUT PRECEDENCE: explicit client `timeoutMs` > operation
 * `timeoutMsOverride` > client fallback.
 *
 * The middle term used to win outright (`op.timeoutMsOverride ?? timeoutMs`),
 * which made every operation-declared deadline a CEILING no caller could
 * raise. For `agents.ask` — a POST that is never auto-retried, running a
 * multi-step tool loop the server does not abort when its caller leaves —
 * that meant a consult exceeding 120s was billed, completed, and
 * unreachable, with no client option, CLI flag or env var able to wait for
 * it. The old test for this block asserted the override beat "the client
 * default" while passing an EXPLICIT 1000ms, so it could not tell the two
 * readings apart; these three cases pin all of them.
 */
describe('PageSpaceClient — timeout precedence', () => {
  const slowOp = defineOperation({
    name: 'widgets.slow',
    method: 'POST',
    path: '/api/widgets/slow',
    inputSchema: z.object({}),
    outputSchema: z.object({ id: z.string() }),
    timeoutMsOverride: 5000,
    description: 'A long-running op.',
  });

  const noOverrideOp = defineOperation({
    name: 'widgets.plain',
    method: 'POST',
    path: '/api/widgets/plain',
    inputSchema: z.object({}),
    outputSchema: z.object({ id: z.string() }),
    description: 'An op with no declared deadline.',
  });

  /** Never resolves; rejects only when its signal aborts. */
  const hangingFetch = () =>
    vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );

  /** Drives fake timers to `ms` and reports whether the call had settled by then. */
  async function settledAfter(promise: Promise<unknown>, ms: number): Promise<boolean> {
    let settled = false;
    promise.catch(() => {}).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(ms);
    return settled;
  }

  it('applies the operation override when the caller set no timeoutMs of their own', async () => {
    vi.useFakeTimers();
    const client = makeClient({ timeoutMs: null, fetch: hangingFetch() as unknown as MakeClientOptions['fetch'] });

    const promise = client.invoke(slowOp, {});
    // Past the 30s built-in fallback would be far too long to wait for here;
    // what matters is that it survives well beyond it and dies at 5000ms.
    expect(await settledAfter(promise, 4999)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).rejects.toBeInstanceOf(TimeoutError);
  });

  /**
   * THE REGRESSION. Before the fix this rejected at 5000ms — the operation's
   * number, not the caller's — and no arrangement of client options could
   * produce a longer wait.
   */
  it('lets an EXPLICIT client timeoutMs override the operation, in both directions', async () => {
    vi.useFakeTimers();
    const client = makeClient({ timeoutMs: 20_000, fetch: hangingFetch() as unknown as MakeClientOptions['fetch'] });

    const promise = client.invoke(slowOp, {});
    // Straight past the operation's own 5000ms: the caller asked for longer.
    expect(await settledAfter(promise, 19_999)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).rejects.toBeInstanceOf(TimeoutError);
  });

  it('lets an explicit client timeoutMs SHORTEN an operation override too', async () => {
    vi.useFakeTimers();
    const client = makeClient({ timeoutMs: 1000, fetch: hangingFetch() as unknown as MakeClientOptions['fetch'] });

    const promise = client.invoke(slowOp, {});
    expect(await settledAfter(promise, 999)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).rejects.toBeInstanceOf(TimeoutError);
  });

  it('falls back to the client timeout for an operation that declares none', async () => {
    vi.useFakeTimers();
    const client = makeClient({ timeoutMs: 1000, fetch: hangingFetch() as unknown as MakeClientOptions['fetch'] });

    const promise = client.invoke(noOverrideOp, {});
    expect(await settledAfter(promise, 999)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).rejects.toBeInstanceOf(TimeoutError);
  });
});

describe('resolveTimeoutMs — the precedence rule itself', () => {
  it('prefers an explicit caller value over an operation override', () => {
    expect(resolveTimeoutMs(20_000, 5_000, 30_000)).toBe(20_000);
  });

  it('prefers an operation override over the fallback when the caller set nothing', () => {
    expect(resolveTimeoutMs(undefined, 5_000, 30_000)).toBe(5_000);
  });

  it('falls back when neither is present', () => {
    expect(resolveTimeoutMs(undefined, undefined, 30_000)).toBe(30_000);
  });

  /** 0 is a real request ("expire immediately"), not an absent one — `??` on a number is a trap. */
  it('treats an explicit 0 as explicit, not as unset', () => {
    expect(resolveTimeoutMs(0, 5_000, 30_000)).toBe(0);
  });
});

describe('PageSpaceClient — registry-derived namespaces', () => {
  it('exposes the built-in seed operations grouped by namespace, mechanically generated (no hand-written wrappers)', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/api/drives')) {
        return jsonResponse(200, [
          {
            id: 'd1',
            name: 'Drive One',
            slug: 'drive-one',
            ownerId: 'u1',
            kind: 'STANDARD',
            isTrashed: false,
            trashedAt: null,
            drivePrompt: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            isOwned: true,
            role: 'OWNER',
            lastAccessedAt: null,
            homePageId: null,
          },
        ]);
      }
      return jsonResponse(200, {
        id: 'p1',
        title: 'Page One',
        type: 'DOCUMENT',
        content: null,
        contentMode: 'markdown',
        parentId: null,
        driveId: 'd1',
        position: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        revision: 1,
        stateHash: null,
        isTrashed: false,
        trashedAt: null,
        aiProvider: null,
        aiModel: null,
        systemPrompt: null,
        enabledTools: null,
        isPaginated: null,
        children: [],
        messages: [],
      });
    });
    const client = makeClient({ fetch: fetchMock });

    expect(typeof client.drives.list).toBe('function');
    expect(typeof client.pages.details).toBe('function');

    const drives = await client.drives.list({});
    expect(drives).toHaveLength(1);
    expect(drives[0]?.id).toBe('d1');

    const page = await client.pages.details({ pageId: 'p1' });
    expect(page.id).toBe('p1');
  });

  it('exposes every drives.* operation defined in operations/drives.ts, not just list (regression: only .list was wired)', () => {
    const client = makeClient({ fetch: vi.fn() });

    expect(typeof client.drives.list).toBe('function');
    expect(typeof client.drives.create).toBe('function');
    expect(typeof client.drives.rename).toBe('function');
    expect(typeof client.drives.updateContext).toBe('function');
    expect(typeof client.drives.trash).toBe('function');
    expect(typeof client.drives.restore).toBe('function');
  });

  it('exposes the Phase 3 agents & conversations namespaces', () => {
    const client = makeClient({ fetch: vi.fn() });

    expect(typeof client.agents.list).toBe('function');
    expect(typeof client.agents.listMultiDrive).toBe('function');
    expect(typeof client.agents.updateConfig).toBe('function');
    expect(typeof client.agents.ask).toBe('function');
    expect(typeof client.agents.listModels).toBe('function');
    expect(typeof client.conversations.list).toBe('function');
    expect(typeof client.conversations.read).toBe('function');
    expect(typeof client.globalConversations.list).toBe('function');
    expect(typeof client.globalConversations.read).toBe('function');
  });

  it('exposes the export namespace (Phase 3 task 10 defined the operations; the facade never wired them)', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/export/markdown')) {
        return new Response('# Hello', { status: 200, headers: { 'X-PageSpace-API-Version': API_VERSION, 'Content-Type': 'text/markdown' } });
      }
      return new Response('a,b\n1,2', { status: 200, headers: { 'X-PageSpace-API-Version': API_VERSION, 'Content-Type': 'text/csv' } });
    });
    const client = makeClient({ fetch: fetchMock });

    expect(typeof client.export.pageMarkdown).toBe('function');
    expect(typeof client.export.sheetCsv).toBe('function');

    await expect(client.export.pageMarkdown({ pageId: 'p1' })).resolves.toBe('# Hello');
    await expect(client.export.sheetCsv({ pageId: 'p1' })).resolves.toBe('a,b\n1,2');
  });

  it('exposes the search namespace (Phase 3 task 3 defined the operations; the facade never wired them)', async () => {
    const globFixture = {
      success: true,
      driveSlug: 'engineering',
      pattern: '**/README*',
      results: [],
      totalResults: 0,
      summary: 'Found 0 pages matching pattern "**/README*"',
      stats: { totalPagesScanned: 0, matchingPages: 0, documentTypes: [], matchTypes: { path: 0, title: 0 } },
      nextSteps: [],
    };
    const regexFixture = {
      success: true,
      driveSlug: 'engineering',
      pattern: 'TODO',
      searchIn: 'content',
      results: [],
      totalResults: 0,
      summary: 'Found 0 pages matching pattern "TODO"',
      stats: { pagesScanned: 0, pagesWithAccess: 0, documentTypes: [] },
      nextSteps: [],
    };
    const multiDriveFixture = {
      success: true,
      searchQuery: 'quarterly report',
      searchType: 'text',
      results: [],
      totalDrives: 0,
      totalMatches: 0,
      summary: 'Found 0 matches across 0 drives',
      stats: { drivesSearched: 0, drivesWithResults: 0, totalMatches: 0 },
      nextSteps: [],
    };
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/search/glob')) return jsonResponse(200, globFixture);
      if (url.includes('/search/regex')) return jsonResponse(200, regexFixture);
      return jsonResponse(200, multiDriveFixture);
    });
    const client = makeClient({ fetch: fetchMock });

    expect(typeof client.search.glob).toBe('function');
    expect(typeof client.search.regex).toBe('function');
    expect(typeof client.search.multiDrive).toBe('function');

    await expect(client.search.glob({ driveId: 'd1', pattern: '**/README*' })).resolves.toEqual(globFixture);
    await expect(client.search.regex({ driveId: 'd1', pattern: 'TODO' })).resolves.toEqual(regexFixture);
    await expect(client.search.multiDrive({ searchQuery: 'quarterly report' })).resolves.toEqual(multiDriveFixture);
  });

  it('exposes the activity & channels namespaces (Phase 5 task 5 wired the facade; Phase 3 task 9 defined the operations)', async () => {
    const activityFixture = {
      activities: [],
      pagination: { total: 0, limit: 50, offset: 0, hasMore: false },
    };
    const sendFixture = {
      id: 'm1',
      content: 'hi',
      createdAt: '2026-01-01T00:00:00.000Z',
      pageId: 'ch1',
      userId: 'u1',
      fileId: null,
      attachmentMeta: null,
      isActive: true,
      editedAt: null,
      aiMeta: null,
      parentId: null,
      replyCount: 0,
      lastReplyAt: null,
      mirroredFromId: null,
      quotedMessageId: null,
      user: { id: 'u1', name: 'Ada', image: null },
      file: null,
      reactions: [],
      mirroredFrom: null,
    };
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/api/activities')) return jsonResponse(200, activityFixture);
      return jsonResponse(200, sendFixture);
    });
    const client = makeClient({ fetch: fetchMock });

    expect(typeof client.activity.get).toBe('function');
    expect(typeof client.channels.send).toBe('function');

    await expect(client.activity.get({})).resolves.toEqual(activityFixture);
    await expect(client.channels.send({ pageId: 'ch1', content: 'hi' })).resolves.toEqual(sendFixture);
  });
});
