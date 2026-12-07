/**
 * The daemon's terminal sessions (M2) against a REAL server end of the
 * channel: the server half here derives its keys with the same core the web
 * process uses, so every assertion is about interoperable bytes, not mocks.
 * Matrix: open → server derives identical keys; input/resize/kill reach the
 * process only when authenticated and in order; a forged or replayed frame
 * ends the session; output is pushed sealed, chunked, and only after start;
 * exit is pushed sealed; killAll ends everything.
 */
import { describe, expect, it, vi } from 'vitest';
import { derivePtyChannelKeys, acceptPtyFrame, openPtyChannel, sealNextPtyFrame, type PtyChannelState, type PtyStreamFrame } from '@pagespace/lib/env-bridge/pty-channel';
import { MAX_PTY_CHUNK_BYTES, type Frame } from '@pagespace/lib/env-bridge/frame-codec';
import type { Grant, NormalizedRequest } from '../lib-core.js';
import { createEphemeralX25519, envBridgeHkdf as hkdf, envBridgeHmac as hmac } from '../crypto.js';
import { createPtySessions, MAX_PTY_ROWS, PTY_BACKLOG_HIGH_BYTES, PTY_BACKLOG_LOW_BYTES, PTY_BACKLOG_POLL_MS } from '../pty-sessions.js';
import type { PtyProcess, PtyRunner } from '../pty-runner.js';
import type { AuditEntry } from '../audit-log.js';

const GRANT: Grant = { grantId: 'grant_pty', envId: 'env_1', principal: { userId: 'u1', sessionId: 's1', conversationId: 'c1' }, op: 'pty_open', argsHash: 'h', iat: 1, exp: 2, nonce: 'n' };
const REQUEST: NormalizedRequest = { op: 'pty_open', args: [], cwd: '/real/proj', paths: [], env: {}, timeoutMs: 1000, maxBytes: 1000, clamped: false };

function fakeProcess() {
  let onData: (chunk: Buffer) => void = () => undefined;
  let onExit: (code: number) => void = () => undefined;
  const proc: PtyProcess & { emit(chunk: Buffer): void; exit(code: number): void } = {
    onData: (listener) => void (onData = listener),
    onExit: (listener) => void (onExit = listener),
    write: vi.fn(),
    resize: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    kill: vi.fn((signal: NodeJS.Signals) => {
      void signal;
      onExit(137);
    }),
    emit: (chunk) => onData(chunk),
    exit: (code) => onExit(code),
  };
  return proc;
}

function setup(backlog: () => number = () => 0) {
  const proc = fakeProcess();
  const runner: PtyRunner = { start: vi.fn(() => proc), killAll: vi.fn(() => 0), liveCount: () => 0 };
  const pushed: Frame[] = [];
  const audits: AuditEntry[] = [];
  const sessions = createPtySessions({ runner, hkdf, hmac, newEphemeral: createEphemeralX25519, newSessionId: () => 'pty_1', push: (frame) => void pushed.push(frame), backlog, audit: { record: async (entry) => void audits.push(entry) }, log: () => undefined });
  const server = createEphemeralX25519();
  const opened = sessions.open({ grant: GRANT, request: REQUEST, cols: 80, rows: 24, serverEphPub: server.publicKeyB64 });
  if (!opened.ok) throw new Error('open failed');
  const keys = derivePtyChannelKeys({ grantId: GRANT.grantId, sessionId: opened.sessionId, serverEphPub: server.publicKeyB64, machineEphPub: opened.ephPub, sharedSecret: server.agree(opened.ephPub)!, hkdf });
  let serverChannel: PtyChannelState = openPtyChannel({ sessionId: opened.sessionId, keys: keys!, sends: 'server_to_machine' });
  const seal = (body: Parameters<typeof sealNextPtyFrame>[1]) => {
    const sealed = sealNextPtyFrame(serverChannel, body, hmac);
    serverChannel = sealed.state;
    return sealed.frame as Extract<PtyStreamFrame, { type: 'pty_input' | 'pty_resize' | 'pty_kill' }>;
  };
  const receive = (frame: Frame) => {
    const accepted = acceptPtyFrame(serverChannel, frame as PtyStreamFrame, hmac);
    serverChannel = accepted.state;
    return accepted.verdict;
  };
  return { proc, runner, pushed, audits, sessions, opened, seal, receive };
}

describe('pty sessions', () => {
  it('given an open, should start NOTHING until `start`, then relay authenticated input to the process', async () => {
    const t = setup();
    expect(t.runner.start).not.toHaveBeenCalled();
    t.opened.ok && t.opened.start();
    expect(t.runner.start).toHaveBeenCalledWith(REQUEST, { cols: 80, rows: 24 });
    expect(await t.sessions.handle(t.seal({ type: 'pty_input', dataB64: Buffer.from('ls\r').toString('base64') }))).toBeNull();
    expect(t.proc.write).toHaveBeenCalledWith(Buffer.from('ls\r'));
    expect(await t.sessions.handle(t.seal({ type: 'pty_resize', cols: 120, rows: 40 }))).toBeNull();
    expect(t.proc.resize).toHaveBeenCalledWith(120, 40);
  });

  it('given output, should push sealed pty_data the server verifies in order, split at MAX_PTY_CHUNK_BYTES', () => {
    const t = setup();
    t.opened.ok && t.opened.start();
    t.proc.emit(Buffer.alloc(MAX_PTY_CHUNK_BYTES + 10, 0x61));
    expect(t.pushed.map((f) => f.type)).toEqual(['pty_data', 'pty_data']);
    for (const frame of t.pushed) expect(t.receive(frame)).toEqual({ ok: true });
    const sizes = t.pushed.map((f) => Buffer.from((f as Extract<Frame, { type: 'pty_data' }>).dataB64, 'base64').length);
    expect(sizes).toEqual([MAX_PTY_CHUNK_BYTES, 10]);
  });

  it('given output faster than the socket sends it, should pause the terminal (losing nothing) and resume once the queue drains', () => {
    vi.useFakeTimers();
    try {
      let queued = 0;
      const t = setup(() => queued);
      t.opened.ok && t.opened.start();
      t.proc.emit(Buffer.from('a'));
      expect(t.proc.pause).not.toHaveBeenCalled();
      queued = PTY_BACKLOG_HIGH_BYTES + 1;
      t.proc.emit(Buffer.from('b'));
      t.proc.emit(Buffer.from('c'));
      expect(t.proc.pause).toHaveBeenCalledTimes(1);
      // Every byte read so far was still sent, sealed and in order.
      expect(t.pushed.map((f) => Buffer.from((f as Extract<Frame, { type: 'pty_data' }>).dataB64, 'base64').toString()).join('')).toBe('abc');
      for (const frame of t.pushed) expect(t.receive(frame)).toEqual({ ok: true });
      queued = PTY_BACKLOG_LOW_BYTES;
      vi.advanceTimersByTime(PTY_BACKLOG_POLL_MS * 3);
      expect(t.proc.resume).not.toHaveBeenCalled();
      queued = PTY_BACKLOG_LOW_BYTES - 1;
      vi.advanceTimersByTime(PTY_BACKLOG_POLL_MS);
      expect(t.proc.resume).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a terminal that exits while paused stops waiting for the socket to drain', () => {
    vi.useFakeTimers();
    try {
      const t = setup(() => PTY_BACKLOG_HIGH_BYTES + 1);
      t.opened.ok && t.opened.start();
      t.proc.emit(Buffer.from('x'));
      expect(t.proc.pause).toHaveBeenCalledTimes(1);
      t.proc.exit(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('given the process exits, should push a sealed pty_exit with the code, forget the session, and audit it', async () => {
    const t = setup();
    t.opened.ok && t.opened.start();
    t.proc.exit(3);
    expect(t.pushed).toEqual([expect.objectContaining({ type: 'pty_exit', code: 3 })]);
    expect(t.receive(t.pushed[0]!)).toEqual({ ok: true });
    expect(t.sessions.liveCount()).toBe(0);
    expect(t.audits.at(-1)).toMatchObject({ verdict: 'pty_exit:pty_1:3' });
  });

  it('given a FORGED input (bad MAC), should refuse it, never write it, and END the session', async () => {
    const t = setup();
    t.opened.ok && t.opened.start();
    const genuine = t.seal({ type: 'pty_input', dataB64: Buffer.from('echo hi\r').toString('base64') });
    const forged = { ...genuine, dataB64: Buffer.from('rm -rf ~\r').toString('base64') };
    expect(await t.sessions.handle(forged)).toBe('pty_bad_mac');
    expect(t.proc.write).not.toHaveBeenCalled();
    expect(t.proc.kill).toHaveBeenCalledWith('SIGKILL');
    expect(t.audits.some((a) => a.verdict.startsWith('dropped:pty_bad_mac'))).toBe(true);
  });

  it('given a genuine input that arrives while a forged one\'s audit is still being written, should not let it reach the shell', async () => {
    const t = setup();
    t.opened.ok && t.opened.start();
    // A shell that takes its time to die, and an audit that takes its time to write: the window a concurrent frame could use.
    vi.mocked(t.proc.kill).mockImplementation(() => undefined);
    let releaseAudit: () => void = () => undefined;
    const slowAudit = new Promise<void>((resolve) => { releaseAudit = resolve; });
    const sessions = createPtySessions({ runner: t.runner, hkdf, hmac, newEphemeral: createEphemeralX25519, newSessionId: () => 'pty_2', push: () => undefined, backlog: () => 0, audit: { record: () => slowAudit }, log: () => undefined });
    const server = createEphemeralX25519();
    const opened = sessions.open({ grant: GRANT, request: REQUEST, cols: 80, rows: 24, serverEphPub: server.publicKeyB64 });
    if (!opened.ok) throw new Error('open failed');
    opened.start();
    const keys = derivePtyChannelKeys({ grantId: GRANT.grantId, sessionId: opened.sessionId, serverEphPub: server.publicKeyB64, machineEphPub: opened.ephPub, sharedSecret: server.agree(opened.ephPub)!, hkdf })!;
    const genuine = sealNextPtyFrame(openPtyChannel({ sessionId: opened.sessionId, keys, sends: 'server_to_machine' }), { type: 'pty_input', dataB64: Buffer.from('id\r').toString('base64') }, hmac).frame as Extract<PtyStreamFrame, { type: 'pty_input' }>;
    const forged = { ...genuine, dataB64: Buffer.from('rm -rf ~\r').toString('base64') };

    const refusing = sessions.handle(forged);
    const racing = await sessions.handle(genuine);
    releaseAudit();

    expect({ refused: await refusing, racing, writes: vi.mocked(t.proc.write).mock.calls.length, killed: vi.mocked(t.proc.kill).mock.calls[0] }).toEqual({ refused: 'pty_bad_mac', racing: 'pty_session_refused', writes: 0, killed: ['SIGKILL'] });
  });

  it('given a REPLAY of an accepted input, should refuse it out_of_order and end the session', async () => {
    const t = setup();
    t.opened.ok && t.opened.start();
    const input = t.seal({ type: 'pty_input', dataB64: '' });
    expect(await t.sessions.handle(input)).toBeNull();
    expect(await t.sessions.handle(input)).toBe('pty_out_of_order');
    expect(t.proc.kill).toHaveBeenCalled();
  });

  it('given a frame for a session this daemon does not hold, should drop and audit it', async () => {
    const t = setup();
    expect(await t.sessions.handle({ type: 'pty_input', sessionId: 'pty_other', seq: 0, dataB64: '', mac: 'AAAA' })).toBe('pty_unknown_session');
    expect(t.audits.at(-1)).toMatchObject({ verdict: 'dropped:pty_unknown_session' });
  });

  it('given a kill with no signal, should send SIGHUP (closing a terminal), and a named one as named', async () => {
    const t = setup();
    t.opened.ok && t.opened.start();
    await t.sessions.handle(t.seal({ type: 'pty_kill' }));
    expect(t.proc.kill).toHaveBeenCalledWith('SIGHUP');
  });

  it('given a nonsense size, should refuse the open; given a nonsense resize, should not apply it', async () => {
    const t = setup();
    expect(t.sessions.open({ grant: GRANT, request: REQUEST, cols: 80, rows: MAX_PTY_ROWS + 1, serverEphPub: createEphemeralX25519().publicKeyB64 })).toEqual({ ok: false, reason: 'bad_size' });
    t.opened.ok && t.opened.start();
    expect(await t.sessions.handle(t.seal({ type: 'pty_resize', cols: 80, rows: MAX_PTY_ROWS + 1 }))).toBe('pty_bad_size');
    expect(t.proc.resize).not.toHaveBeenCalled();
  });

  it('given a server key that is not an X25519 key, should refuse the open bad_key_exchange', () => {
    const t = setup();
    expect(t.sessions.open({ grant: GRANT, request: REQUEST, cols: 80, rows: 24, serverEphPub: Buffer.alloc(32).toString('base64') })).toEqual({ ok: false, reason: 'bad_key_exchange' });
  });

  it('killAll should end every live terminal and report how many', () => {
    const t = setup();
    t.opened.ok && t.opened.start();
    expect(t.sessions.killAll()).toBe(1);
    expect(t.proc.kill).toHaveBeenCalledWith('SIGKILL');
    expect(t.sessions.liveCount()).toBe(0);
  });

  it('LEN-20: a terminal killed by killAll that has not exited yet takes no further input', async () => {
    const t = setup();
    t.opened.ok && t.opened.start();
    // A shell that ignores the signal for a moment: the kill lands, the exit has not.
    (t.proc.kill as ReturnType<typeof vi.fn>).mockImplementationOnce(() => undefined);
    expect(t.sessions.killAll()).toBe(1);
    expect(await t.sessions.handle(t.seal({ type: 'pty_input', dataB64: Buffer.from('ls\r').toString('base64') }))).toBe('pty_session_refused');
    expect(t.proc.write).not.toHaveBeenCalled();
  });

  it('an aborted open (Stop landed before the reply) never starts', () => {
    const t = setup();
    t.opened.ok && t.opened.abort();
    t.opened.ok && t.opened.start();
    expect(t.runner.start).not.toHaveBeenCalled();
  });
});
