/**
 * The realtime side of a LOCAL terminal (M2): a PtyShell over the signed web
 * proxy. Matrix: the open request names the env, session, shell and person;
 * the SSE stream drives output, approval and exit; keystrokes typed before
 * `opened` are held and then sent in order, one request in flight; kill hangs
 * up and never reports an exit to a handler that already ended the session;
 * refusals become a sentence the person can act on.
 */
import { describe, expect, it, vi } from 'vitest';
import { LOCAL_PTY_ROUTES } from '@pagespace/lib/agent-workspaces/local-pty-contract';
import { createLocalPtyShellOpener, localLaunch, localPtyEndMessage, type OpenLocalPtyShellArgs } from '../local-pty-shell';

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

/** A controllable SSE body. */
function sse() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  const encoder = new TextEncoder();
  return {
    response: new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    send: (event: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)),
    ping: () => controller.enqueue(encoder.encode(': ping\n\n')),
    end: () => controller.close(),
  };
}

function setup(openResponse: Response) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  let releaseInput: (() => void) | null = null;
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).replace('https://web.test', '');
    calls.push({ path, body: JSON.parse(String(init?.body)) });
    if (path === LOCAL_PTY_ROUTES.open) return openResponse;
    if (path === LOCAL_PTY_ROUTES.input && releaseInput === null) {
      // Hold the FIRST input request open so the test can see coalescing.
      return new Promise<Response>((resolve) => {
        releaseInput = () => resolve(new Response('{"ok":true}', { status: 200 }));
      });
    }
    return new Response('{"ok":true}', { status: 200 });
  }) as unknown as typeof fetch;
  const output: string[] = [];
  const exits: number[] = [];
  const approvals: unknown[] = [];
  const args: OpenLocalPtyShellArgs = {
    envId: 'env_1',
    workspaceId: 'ws_1',
    shellId: 'sh_1',
    actor: { userId: 'owner', authentication: null },
    cols: 80,
    rows: 24,
    onOutput: (data) => void output.push(data),
    onExit: (code) => void exits.push(code),
    onApproval: (approval) => void approvals.push(approval),
  };
  const shell = createLocalPtyShellOpener({ webUrl: 'https://web.test', fetchFn, signHeaders: () => ({ 'x-broadcast-signature': 't=1,v1=x' }) })(args);
  return { shell, calls, output, exits, approvals, releaseInput: () => releaseInput?.() };
}

describe('local pty shell', () => {
  it('should open with the env, workspace, shell, person and size — and stream output, decoding UTF-8 split across chunks', async () => {
    const stream = sse();
    const t = setup(stream.response);
    expect(t.calls[0]).toEqual({ path: LOCAL_PTY_ROUTES.open, body: { envId: 'env_1', workspaceId: 'ws_1', shellId: 'sh_1', actor: { userId: 'owner', authentication: null }, cols: 80, rows: 24 } });
    stream.send({ type: 'opened', sessionId: 'pty_1' });
    const euro = Buffer.from('€');
    stream.send({ type: 'data', dataB64: euro.subarray(0, 1).toString('base64') });
    stream.ping();
    stream.send({ type: 'data', dataB64: euro.subarray(1).toString('base64') });
    await flush();
    expect(t.output.join('')).toBe('€');
    stream.send({ type: 'exit', code: 0, reason: 'exited' });
    await flush();
    expect(t.exits).toEqual([0]);
  });

  it('given approval pending, should tell the person and the pane, then clear it once opened', async () => {
    const stream = sse();
    const t = setup(stream.response);
    stream.send({ type: 'pending', challengeId: 'ch_1', expiresAt: 123 });
    await flush();
    expect(t.approvals).toEqual([{ challengeId: 'ch_1', envId: 'env_1', expiresAt: 123 }]);
    expect(t.output.join('')).toMatch(/approve this terminal/);
    stream.send({ type: 'opened', sessionId: 'pty_1' });
    await flush();
    expect(t.approvals.at(-1)).toBeNull();
  });

  it('should hold keystrokes typed before `opened`, then send them IN ORDER with one request in flight (the rest coalesced)', async () => {
    const stream = sse();
    const t = setup(stream.response);
    t.shell.write('l');
    t.shell.write('s');
    t.shell.resize(100, 30);
    stream.send({ type: 'opened', sessionId: 'pty_1' });
    await flush();
    t.shell.write(' -la');
    t.shell.write('\r');
    await flush();
    const inputs = () => t.calls.filter((c) => c.path === LOCAL_PTY_ROUTES.input).map((c) => Buffer.from(String(c.body.dataB64), 'base64').toString());
    expect(inputs()).toEqual(['ls']);
    expect(t.calls.find((c) => c.path === LOCAL_PTY_ROUTES.resize)?.body).toEqual({ envId: 'env_1', sessionId: 'pty_1', cols: 100, rows: 30 });
    t.releaseInput();
    await flush();
    expect(inputs()).toEqual(['ls', ' -la\r']);
  });

  it('kill should hang up on the machine and NEVER report an exit (the handler already ended the session)', async () => {
    const stream = sse();
    const t = setup(stream.response);
    stream.send({ type: 'opened', sessionId: 'pty_1' });
    await flush();
    t.shell.kill('idle-reap');
    await flush();
    expect(t.calls.find((c) => c.path === LOCAL_PTY_ROUTES.kill)?.body).toEqual({ envId: 'env_1', sessionId: 'pty_1', signal: 'SIGHUP' });
    expect(t.exits).toEqual([]);
  });

  it('given the open refused (not connected), should print the actionable sentence and exit', async () => {
    const t = setup(new Response(JSON.stringify({ ok: false, reason: 'not_connected' }), { status: 409 }));
    await flush();
    expect(t.output.join('')).toMatch(/pagespace env connect/);
    expect(t.exits).toEqual([1]);
  });

  it('given the stream ends without an exit, should report the connection lost — exactly once', async () => {
    const stream = sse();
    const t = setup(stream.response);
    stream.send({ type: 'opened', sessionId: 'pty_1' });
    stream.end();
    await flush();
    expect(t.output.join('')).toMatch(/connection to your computer was lost/);
    expect(t.exits).toEqual([1]);
  });

  it('never quiesces and ignores viewer attention (a local machine is not paused by PageSpace)', () => {
    const t = setup(sse().response);
    expect(t.shell.isQuiesced()).toBe(false);
    expect(() => t.shell.setViewerAttached(false)).not.toThrow();
  });
});

describe('localLaunch / localPtyEndMessage', () => {
  it('a plain shell runs the owner\'s login shell (no command); an override runs through sh -c; an agent type runs as named', () => {
    expect(localLaunch({ command: 'shell', args: [], commandOverride: null })).toEqual({});
    expect(localLaunch({ command: 'shell', args: [], commandOverride: 'npm run dev' })).toEqual({ command: 'sh', args: ['-c', 'npm run dev'] });
    expect(localLaunch({ command: 'claude', args: ['--x'], commandOverride: null })).toEqual({ command: 'claude', args: ['--x'] });
  });

  it('says nothing for a normal end, and something actionable for every other', () => {
    expect(localPtyEndMessage('exited')).toBeUndefined();
    expect(localPtyEndMessage('closed')).toBeUndefined();
    for (const reason of ['not_connected', 'paused', 'denied', 'unsupported', 'declined', 'approval_expired', 'channel_error', 'disconnected', 'revoked']) {
      expect(localPtyEndMessage(reason)).toEqual(expect.any(String));
    }
  });
});
