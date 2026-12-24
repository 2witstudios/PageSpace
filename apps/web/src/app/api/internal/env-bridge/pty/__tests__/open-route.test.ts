// @vitest-environment node
/**
 * POST /api/internal/env-bridge/pty/open (M2): the signature is checked before
 * the body is read as anything; the request is replayed to the instance that
 * holds the machine; the PERSON is gated here; and a terminal's life streams
 * back as server-sent events, ending with exactly one `exit`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSignedBroadcastHeaders } from '@pagespace/lib/auth/broadcast-auth';
import type { PtyChannelListener } from '@/lib/env-bridge/pty-channels';

vi.mock('@pagespace/lib/services/drive-envs/local-envs-enabled', () => ({ isLocalEnvsEnabled: vi.fn(() => true) }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { api: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }, logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }));
const resolveHolderRoute = vi.fn();
vi.mock('@/lib/env-bridge/instance-routing', async (importOriginal) => ({ ...(await importOriginal<object>()), resolveHolderRoute: (...args: unknown[]) => resolveHolderRoute(...args) }));
const gateLocalEnvBind = vi.fn();
vi.mock('@/lib/drive-envs/drive-envs-runtime', () => ({ gateLocalEnvTerminal: (...args: unknown[]) => gateLocalEnvBind(...args) }));
const registry = { open: vi.fn(), abandon: vi.fn() };
vi.mock('@/lib/env-bridge/pty-channels', () => ({ getPtyChannelRegistry: async () => registry }));

const { findSessionRecord, canAssistantUseLocalEnvironment } = vi.hoisted(() => ({
  findSessionRecord: vi.fn(), canAssistantUseLocalEnvironment: vi.fn(),
}));
vi.mock('@/lib/agent-workspaces/agent-workspaces-runtime', () => ({ findSessionRecord }));
vi.mock('@/lib/drive-envs/assistant-environment-policy', () => ({ canAssistantUseLocalEnvironment }));

process.env.REALTIME_BROADCAST_SECRET = 'x'.repeat(48);

const BODY = { envId: 'env_1', workspaceId: 'ws_1', shellId: 'sh_1', actor: { userId: 'owner', authentication: { authenticatedAtMs: 1, assurance: 'single_factor' } }, cols: 80, rows: 24 };

async function post(body: unknown = BODY, sign = true, signal?: AbortSignal) {
  const raw = JSON.stringify(body);
  const headers = sign ? createSignedBroadcastHeaders(raw) : { 'content-type': 'application/json' };
  const { POST } = await import('../open/route');
  return POST(new Request('https://web.test/api/internal/env-bridge/pty/open', { method: 'POST', body: raw, headers, ...(signal !== undefined && { signal }) }));
}

async function readEvents(response: Response): Promise<unknown[]> {
  const text = await response.text();
  return text.split('\n\n').filter((chunk) => chunk.startsWith('data: ')).map((chunk) => JSON.parse(chunk.slice(6)));
}

beforeEach(() => {
  vi.clearAllMocks();
  resolveHolderRoute.mockResolvedValue({ kind: 'local' });
  gateLocalEnvBind.mockResolvedValue({ ok: true, envId: 'env_1' });
});

describe('POST /api/internal/env-bridge/pty/open', () => {
  it('given no valid signature, should 401 and touch nothing', async () => {
    const response = await post(BODY, false);
    expect(response.status).toBe(401);
    expect(gateLocalEnvBind).not.toHaveBeenCalled();
    expect(registry.open).not.toHaveBeenCalled();
  });

  it('given another instance holds the machine, should answer fly-replay to it', async () => {
    resolveHolderRoute.mockResolvedValue({ kind: 'replay', instanceId: 'abc123' });
    const response = await post();
    expect(response.headers.get('fly-replay')).toBe('instance=abc123');
    expect(registry.open).not.toHaveBeenCalled();
  });

  it('given the machine is not connected anywhere, should 409 not_connected', async () => {
    resolveHolderRoute.mockResolvedValue({ kind: 'not_connected' });
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: 'not_connected' });
  });

  it('given the person is refused by the local-env gate (not the owner), should 403 and sign nothing', async () => {
    gateLocalEnvBind.mockResolvedValue({ ok: false, refusal: 'bind_policy' });
    const response = await post();
    expect(response.status).toBe(403);
    expect(gateLocalEnvBind).toHaveBeenCalledWith({ envId: 'env_1', requester: expect.objectContaining({ via: 'credential', userId: 'owner' }) });
    expect(registry.open).not.toHaveBeenCalled();
  });

  it('LEN-20: given a computer whose level does not allow terminals (Files only), should 403 denied and open nothing', async () => {
    gateLocalEnvBind.mockResolvedValue({ ok: false, refusal: 'level_denied' });
    const response = await post();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ ok: false, reason: 'denied', refusal: 'level_denied' });
    expect(registry.open).not.toHaveBeenCalled();
  });

  it('carries a headless assistant conversation into the frozen terminal grant and rechecks the workspace it runs in', async () => {
    findSessionRecord.mockResolvedValue({ id: BODY.workspaceId, envId: BODY.envId, ownerId: BODY.actor.userId, endedAt: null });
    canAssistantUseLocalEnvironment.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    registry.open.mockImplementationOnce(async ({ listener, authorizeAssistantRequest }: {
      listener: PtyChannelListener; authorizeAssistantRequest: () => Promise<boolean>;
    }) => {
      expect(await authorizeAssistantRequest()).toBe(true);
      expect(await authorizeAssistantRequest()).toBe(false);
      listener.onExit(null, 'denied');
      return { kind: 'ended', reason: 'denied' };
    });
    expect(await readEvents(await post({ ...BODY, assistantConversationId: 'assistant-thread' }))).toEqual([
      { type: 'exit', code: null, reason: 'denied' },
    ]);
    expect(registry.open).toHaveBeenCalledWith(expect.objectContaining({
      envId: BODY.envId, principal: { userId: BODY.actor.userId, sessionId: BODY.workspaceId, conversationId: 'assistant-thread' },
      authorizeAssistantRequest: expect.any(Function),
    }));
    expect(canAssistantUseLocalEnvironment).toHaveBeenCalledWith(expect.objectContaining({ userId: BODY.actor.userId }), 'assistant-thread', BODY.envId);
  });

  // #3318: a shell on a named environment lives in the person's workspace THERE, not in the asking conversation's own.
  it.each([
    ['the person\'s own active workspace on that computer', {}, true],
    ['another person\'s workspace', { ownerId: 'someone-else' }, false],
    ['a workspace on another environment', { envId: 'env_2' }, false],
    ['an ended workspace', { endedAt: new Date() }, false],
    ['no workspace', null, false],
  ])('given an assistant opening in %s, should authorize it: %#', async (_name, over, allowed) => {
    findSessionRecord.mockResolvedValue(over && { id: BODY.workspaceId, envId: BODY.envId, ownerId: BODY.actor.userId, endedAt: null, ...over });
    canAssistantUseLocalEnvironment.mockResolvedValue(true);
    let authorized: boolean | undefined;
    registry.open.mockImplementationOnce(async ({ listener, authorizeAssistantRequest }: {
      listener: PtyChannelListener; authorizeAssistantRequest: () => Promise<boolean>;
    }) => {
      authorized = await authorizeAssistantRequest();
      listener.onExit(null, 'denied');
    });
    await readEvents(await post({ ...BODY, assistantConversationId: 'assistant-thread' }));
    expect(authorized).toBe(allowed);
    expect(findSessionRecord).toHaveBeenCalledWith(BODY.workspaceId);
  });

  it('given an allowed open, should stream opened → data → exit under the grant principal (session, shell) and close', async () => {
    registry.open.mockImplementation(async ({ listener }: { listener: PtyChannelListener }) => {
      listener.onOpened('pty_1', true);
      listener.onData(Buffer.from('hi'));
      listener.onExit(0, 'exited');
      return { kind: 'opened', sessionId: 'pty_1' };
    });
    const response = await post();
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(await readEvents(response)).toEqual([
      { type: 'opened', sessionId: 'pty_1', approved: true },
      { type: 'data', dataB64: Buffer.from('hi').toString('base64') },
      { type: 'exit', code: 0, reason: 'exited' },
    ]);
    expect(registry.open).toHaveBeenCalledWith(expect.objectContaining({ envId: 'env_1', cols: 80, rows: 24, principal: { userId: 'owner', sessionId: 'ws_1', conversationId: 'shell:sh_1' } }));
  });

  it('given the caller already went away before the stream started, should open nothing and let the terminal go', async () => {
    const aborted = new AbortController();
    aborted.abort();
    const response = await post(BODY, true, aborted.signal);
    expect(await readEvents(response)).toEqual([]);
    expect(registry.open).not.toHaveBeenCalled();
    expect(registry.abandon).toHaveBeenCalledTimes(1);
  });

  it('given the reader cancels while the open is still in flight, should abandon that open (so a late answer is hung up) and stop the keepalive', async () => {
    let heard: PtyChannelListener | null = null;
    registry.open.mockImplementation(({ listener }: { listener: PtyChannelListener }) => {
      heard = listener;
      return new Promise(() => undefined);
    });
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    const response = await post();
    await response.body?.cancel();
    expect(registry.abandon).toHaveBeenCalledWith(heard);
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });

  it('given a terminal whose reader falls far behind its output, should end it as stalled rather than hold the output without bound', async () => {
    let heard: PtyChannelListener | null = null;
    registry.open.mockImplementation(async ({ listener }: { listener: PtyChannelListener }) => {
      heard = listener;
      listener.onOpened('pty_1', true);
      const chunk = Buffer.alloc(1024 * 1024, 0x79);
      for (let i = 0; i < 12; i += 1) listener.onData(chunk);
      return { kind: 'opened', sessionId: 'pty_1' };
    });
    const response = await post();
    const events = (await readEvents(response)) as Array<{ type: string; reason?: string }>;
    const tail = events.at(-1);
    expect(tail).toEqual({ type: 'exit', code: null, reason: 'stalled' });
    expect(events.filter((event) => event.type === 'exit')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'data').length).toBeLessThan(12);
    expect(registry.abandon).toHaveBeenCalledWith(heard);
  });

  it('should not queue keepalive pings behind output the reader has not taken (only an idle reader is pinged)', async () => {
    vi.useFakeTimers();
    try {
      let heard: PtyChannelListener | null = null;
      registry.open.mockImplementation(async ({ listener }: { listener: PtyChannelListener }) => {
        heard = listener;
        listener.onOpened('pty_1', true);
        // More than the high-water mark, well under the stall budget: the reader is behind, not idle.
        listener.onData(Buffer.alloc(512 * 1024, 0x61));
        return { kind: 'opened', sessionId: 'pty_1' };
      });
      const response = await post();
      await vi.advanceTimersByTimeAsync(0);
      expect(heard).not.toBeNull();
      await vi.advanceTimersByTimeAsync(15_000 * 4);
      (heard as unknown as PtyChannelListener).onExit(0, 'exited');
      vi.useRealTimers();
      const text = await response.text();
      expect(text).not.toContain(': ping');
      expect(text.trimEnd().endsWith('"reason":"exited"}')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('given a body that is not the contract, should 400', async () => {
    const response = await post({ ...BODY, cols: 0 });
    expect(response.status).toBe(400);
  });
});
