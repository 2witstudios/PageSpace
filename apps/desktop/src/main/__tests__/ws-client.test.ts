import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sockets = vi.hoisted(() => [] as { close: ReturnType<typeof vi.fn> }[]);
vi.mock('ws', () => ({
  default: class {
    static OPEN = 1;
    readyState = 1;
    on = vi.fn();
    close = vi.fn();
    constructor() { sockets.push(this); }
  },
}));
vi.mock('../mcp-manager', () => ({ getMCPManager: vi.fn() }));
vi.mock('../fetch-proxy-handler', () => ({ handleFetchProxyRequest: vi.fn() }));
vi.mock('../logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../auth-storage', () => ({ loadAuthSession: vi.fn(async () => ({ sessionToken: 'ps_sess_a' })) }));

import { ensureWSClient, getWSClient, shutdownWSClient } from '../ws-client';

describe('the server connection across sign-out and sign-in', () => {
  let answer: (response: Response) => void;
  const fetchMock = vi.fn();
  const token = () => Response.json({ token: 'ps_mcp_a' });

  beforeEach(() => {
    vi.useFakeTimers();
    sockets.length = 0;
    fetchMock.mockReset().mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    shutdownWSClient();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('is closed by a shutdown, and started again by the next sign-in', async () => {
    ensureWSClient();
    await vi.advanceTimersByTimeAsync(2000);
    answer(token());
    await vi.advanceTimersByTimeAsync(0);
    shutdownWSClient();
    expect(sockets[0].close).toHaveBeenCalledOnce();
    expect(getWSClient()).toBeNull();

    ensureWSClient();
    await vi.advanceTimersByTimeAsync(2000);
    answer(token());
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
  });

  it.each([['a token', token], ['no token', () => new Response(null, { status: 401 })]])('opens nothing and tries no more when shut down before %s arrives', async (_, response) => {
    ensureWSClient();
    await vi.advanceTimersByTimeAsync(2000);
    shutdownWSClient();
    answer(response());
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sockets).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('connects once when shut down and started again before its first connect', async () => {
    fetchMock.mockImplementation(async () => token());
    ensureWSClient();
    await vi.advanceTimersByTimeAsync(1000);
    shutdownWSClient();
    ensureWSClient();
    await vi.advanceTimersByTimeAsync(1500);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(1);
  });

  it('keeps the one that runs', () => {
    ensureWSClient();
    const running = getWSClient();
    ensureWSClient();
    expect(getWSClient()).toBe(running);
  });
});
