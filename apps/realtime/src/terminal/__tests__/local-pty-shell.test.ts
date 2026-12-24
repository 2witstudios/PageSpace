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
import { createLocalPtyShellOpener, localLaunch, localPtyEndMessage, MAX_INPUT_BYTES_PER_REQUEST, takeInputChunk, type OpenLocalPtyShellArgs } from '../local-pty-shell';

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
    raw: (text: string) => controller.enqueue(encoder.encode(text)),
    end: () => controller.close(),
  };
}

function setup(openResponse: Response, options: { inputResponse?: () => Promise<Response>; webUrl?: string | undefined; failOpen?: Error; args?: Partial<OpenLocalPtyShellArgs> } = {}) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  let releaseInput: (() => void) | null = null;
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).replace('https://web.test', '');
    calls.push({ path, body: JSON.parse(String(init?.body)) });
    if (path === LOCAL_PTY_ROUTES.open) {
      if (options.failOpen) throw options.failOpen;
      return openResponse;
    }
    if (path === LOCAL_PTY_ROUTES.input && options.inputResponse) return options.inputResponse();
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
    ...options.args,
  };
  const logs: string[] = [];
  const shell = createLocalPtyShellOpener({ webUrl: 'webUrl' in options ? options.webUrl : 'https://web.test', fetchFn, signHeaders: () => ({ 'x-broadcast-signature': 't=1,v1=x' }), log: (message) => void logs.push(message) })(args);
  return { shell, calls, output, exits, approvals, logs, releaseInput: () => releaseInput?.() };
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

  it('given a paste larger than one request can carry, should send it in several requests, in order, never splitting a character', async () => {
    const stream = sse();
    const t = setup(stream.response, { inputResponse: async () => new Response('{"ok":true}', { status: 200 }) });
    stream.send({ type: 'opened', sessionId: 'pty_1' });
    await flush();
    const paste = 'é'.repeat(MAX_INPUT_BYTES_PER_REQUEST); // two bytes each: twice what one request carries
    t.shell.write(paste);
    t.shell.write('!');
    for (let i = 0; i < 5; i += 1) await flush();
    const bodies = t.calls.filter((c) => c.path === LOCAL_PTY_ROUTES.input).map((c) => Buffer.from(String(c.body.dataB64), 'base64'));
    expect(bodies.length).toBeGreaterThan(1);
    for (const body of bodies) expect(body.length).toBeLessThanOrEqual(MAX_INPUT_BYTES_PER_REQUEST);
    expect(bodies.map((body) => body.toString('utf8')).join('')).toBe(`${paste}!`);
  });

  it('given input the web refuses, or a request that fails, should log it and keep sending what follows', async () => {
    const stream = sse();
    let n = 0;
    const t = setup(stream.response, {
      inputResponse: async () => {
        n += 1;
        if (n === 1) return new Response('{}', { status: 413 });
        if (n === 2) throw new Error('socket hang up');
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    stream.send({ type: 'opened', sessionId: 'pty_1' });
    await flush();
    t.shell.write('a');
    await flush();
    t.shell.write('b');
    await flush();
    t.shell.write('c');
    await flush();
    expect(t.logs).toEqual(['Local terminal refused input', 'Local terminal input failed']);
    expect(t.calls.filter((c) => c.path === LOCAL_PTY_ROUTES.input)).toHaveLength(3);
  });

  it('given no web URL configured, should report the exit only AFTER the opener returned (the caller installs the session first)', async () => {
    const t = setup(sse().response, { webUrl: undefined });
    expect(t.exits).toEqual([]);
    await flush();
    expect(t.exits).toEqual([1]);
    expect(t.output.join('')).toMatch(/could not be opened/);
    expect(t.calls).toEqual([]);
  });

  it('given a refusal whose body is not JSON, should still end the terminal with a sentence', async () => {
    const t = setup(new Response('<html>bad gateway</html>', { status: 502 }));
    await flush();
    expect(t.exits).toEqual([1]);
    expect(t.output.join('')).toMatch(/could not be opened/);
  });

  it('should skip stream lines that are not JSON or not the contract, and end with code 1 when an exit names none', async () => {
    const stream = sse();
    const t = setup(stream.response);
    stream.send({ type: 'opened', sessionId: 'pty_1' });
    stream.raw('data: {not json\n\n');
    stream.send({ type: 'nonsense' });
    stream.send({ type: 'exit', code: null, reason: 'denied' });
    await flush();
    expect(t.exits).toEqual([1]);
    expect(t.output.join('')).toMatch(/not allowed/);
  });

  it('given an OK open with no stream body, should end the terminal as refused', async () => {
    const t = setup(new Response(null, { status: 200 }));
    await flush();
    expect(t.exits).toEqual([1]);
    expect(t.logs).toContain('Local terminal open refused');
  });

  it('given the open request itself fails, should report the connection lost and log it; after a kill it logs nothing and reports nothing', async () => {
    const t = setup(sse().response, { failOpen: new Error('ECONNREFUSED') });
    await flush();
    expect(t.exits).toEqual([1]);
    expect(t.logs).toContain('Local terminal stream failed');
    expect(t.output.join('')).toMatch(/connection to your computer was lost/);

    const killed = setup(sse().response, { failOpen: new Error('aborted') });
    killed.shell.kill('forced-teardown');
    await flush();
    expect(killed.exits).toEqual([]);
    expect(killed.logs).toEqual(['Local terminal killed']);
  });

  it('kill before the terminal opened should not post a hang-up (there is no session yet) and ignores later writes and resizes', async () => {
    const stream = sse();
    const t = setup(stream.response);
    t.shell.kill('forced-teardown');
    t.shell.kill('forced-teardown');
    await flush();
    expect(t.calls.filter((c) => c.path === LOCAL_PTY_ROUTES.kill)).toEqual([]);
    expect(t.logs).toEqual(['Local terminal killed']);
    expect(t.exits).toEqual([]);
  });

  it('after the terminal exited, writes and resizes go nowhere', async () => {
    const stream = sse();
    const t = setup(stream.response);
    stream.send({ type: 'opened', sessionId: 'pty_1' });
    stream.send({ type: 'exit', code: 0, reason: 'exited' });
    // The stream closing after its exit is not a second end.
    stream.end();
    await flush();
    expect(t.exits).toEqual([0]);
    const before = t.calls.length;
    t.shell.write('ls\r');
    t.shell.resize(90, 20);
    await flush();
    expect(t.calls.length).toBe(before);
  });

  it('should flush a character split across the last chunk when the terminal ends', async () => {
    const stream = sse();
    const t = setup(stream.response);
    stream.send({ type: 'opened', sessionId: 'pty_1' });
    stream.send({ type: 'data', dataB64: Buffer.from('€').subarray(0, 2).toString('base64') });
    stream.send({ type: 'exit', code: 0, reason: 'exited' });
    await flush();
    expect(t.output.join('')).toBe('\ufffd');
    expect(t.exits).toEqual([0]);
  });

  it('given a command and args, should name them in the open; with no optional hooks or deps, should sign with the shared secret and still end cleanly', async () => {
    vi.stubEnv('REALTIME_BROADCAST_SECRET', 'y'.repeat(48));
    const seen: Array<{ body: Record<string, unknown>; headers: Record<string, string> }> = [];
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push({ body: JSON.parse(String(init?.body)), headers: init?.headers as Record<string, string> });
      throw 'not an Error';
    }) as unknown as typeof fetch;
    const exits: number[] = [];
    createLocalPtyShellOpener({ webUrl: 'https://web.test', fetchFn })({
      envId: 'env_1', workspaceId: 'ws_1', shellId: 'sh_1', actor: { userId: 'owner', authentication: null }, cols: 80, rows: 24,
      command: 'claude', args: ['--resume'],
      onOutput: () => undefined,
      onExit: (code) => void exits.push(code),
    });
    await flush();
    expect(seen[0]?.body).toMatchObject({ command: 'claude', args: ['--resume'] });
    expect(Object.keys(seen[0]?.headers ?? {}).map((key) => key.toLowerCase())).toContain('x-broadcast-signature');
    expect(exits).toEqual([1]);
    vi.unstubAllEnvs();

    // No web URL and no deps at all: nothing is fetched and the end is still reported.
    const bare: number[] = [];
    createLocalPtyShellOpener({ webUrl: undefined })({ envId: 'e', workspaceId: 'w', shellId: 's', actor: { userId: 'u', authentication: null }, cols: 1, rows: 1, onOutput: () => undefined, onExit: (code) => void bare.push(code) });
    await flush();
    expect(bare).toEqual([1]);
  });

  it('given an input request that rejects with a non-Error, should still log it and carry on', async () => {
    const stream = sse();
    const t = setup(stream.response, { inputResponse: () => Promise.reject('boom') });
    stream.send({ type: 'opened', sessionId: 'pty_1' });
    await flush();
    t.shell.write('a');
    await flush();
    expect(t.logs).toEqual(['Local terminal input failed']);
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
    expect(localPtyEndMessage('desktop_permission_denied')).toContain('Edit permissions');
    for (const reason of ['not_connected', 'paused', 'denied', 'unsupported', 'declined', 'approval_expired', 'approval_unavailable', 'channel_error', 'stalled', 'disconnected', 'revoked', 'error', 'something_new']) {
      expect(localPtyEndMessage(reason)).toEqual(expect.any(String));
    }
  });

  it('the advice matches the access-level model: no passkey to add, no "Terminal" operation to allow', () => {
    // A daemon that predates one-click approvals cannot use the click; the fix is the software on that computer.
    const unproven = localPtyEndMessage('approval_unproven');
    expect(unproven).toMatch(/Update PageSpace on that computer/);
    expect(unproven).toMatch(/pagespace env connect/);
    expect(unproven).not.toMatch(/passkey/);
    // A daemon with nowhere to ask: the terminal running it is where the question can be answered.
    const unavailable = localPtyEndMessage('approval_unavailable');
    expect(unavailable).toMatch(/pagespace env connect/);
    expect(unavailable).not.toMatch(/passkey/);
    // Refused by the computer's level or by an exception for this assistant. There is no "Terminal" operation to allow any more.
    for (const reason of ['denied', 'unsupported'] as const) {
      expect(localPtyEndMessage(reason), reason).not.toMatch(/allow "Terminal"/);
      expect(localPtyEndMessage(reason), reason).not.toMatch(/passkey/);
    }
    expect(localPtyEndMessage('denied')).toMatch(/Ask me or Full access/);
  });

  it('takeInputChunk keeps everything that fits, and otherwise cuts at a character boundary', () => {
    expect(takeInputChunk('abc', 8)).toEqual({ chunk: Buffer.from('abc'), rest: '' });
    expect(takeInputChunk('abcdef', 4)).toEqual({ chunk: Buffer.from('abcd'), rest: 'ef' });
    // '€' is three bytes: a cut at 4 would land inside the second one, so it backs off to 3.
    expect(takeInputChunk('€€', 4)).toEqual({ chunk: Buffer.from('€'), rest: '€' });
  });
});

describe('a terminal that must be approved', () => {
  const run = async (event: Record<string, unknown>) => {
    const stream = sse();
    const opened: unknown[] = [];
    const t = setup(stream.response, { args: { requireApproval: true, onOpened: (info) => void opened.push(info) } });
    t.shell.write('rm x\n');
    stream.send({ type: 'opened', sessionId: 'pty_1', ...event });
    await flush();
    return { paths: t.calls.map((call) => call.path), opened, exits: t.exits };
  };

  it('given it opened without the owner being asked, should hang it up and send none of the held keystrokes', async () => {
    for (const event of [{ approved: false }, {}]) {
      expect(await run(event)).toEqual({ paths: [LOCAL_PTY_ROUTES.open, LOCAL_PTY_ROUTES.kill], opened: [], exits: [1] });
    }
  });

  it('given the owner approved it, should report that and send them', async () => {
    expect(await run({ approved: true })).toEqual({ paths: [LOCAL_PTY_ROUTES.open, LOCAL_PTY_ROUTES.input], opened: [{ approved: true }], exits: [] });
  });
});
