/**
 * The web end of a local terminal (M2), against a simulated MACHINE end built
 * from the same pure core the daemon runs — so every assertion is about bytes
 * the two ends actually agree on. Matrix: open → opened; approval → pending,
 * then the click's reply opens it (or a deny / expiry ends it); output is
 * delivered only when authenticated and in order; a forged frame ends the
 * terminal and tells the machine to kill it; input is sealed and chunked; the
 * socket's loss or a Stop ends everything; closing hangs up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { decodeFrame, MAX_PTY_CHUNK_BYTES, type Frame } from '@pagespace/lib/env-bridge/frame-codec';
import type { MachineResultFrame } from '@pagespace/lib/env-bridge/machine-signatures';
import { acceptPtyFrame, derivePtyChannelKeys, openPtyChannel, sealNextPtyFrame, type PtyChannelState, type PtyStreamFrame } from '@pagespace/lib/env-bridge/pty-channel';
import type { UnsignedGrantFrame } from '@pagespace/lib/env-bridge/grant-args';
import { createEphemeralX25519, envBridgeHkdf as hkdf, envBridgeHmac as hmac } from '../crypto';
import { EnvBridgeError } from '../bridge-client';
import { EARLY_FRAME_TTL_MS, MAX_EARLY_FRAMES_PER_SESSION, MAX_EARLY_SESSIONS, PtyChannelRegistry, type PtyChannelListener } from '../pty-channels';

vi.mock('@pagespace/lib/logging/logger-config', () => ({ logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } }));

const ENV = 'env_1';
const PRINCIPAL = { userId: 'owner', sessionId: 'ws_1', conversationId: 'shell:sh_1' };

function fakeSocket() {
  const sent: Frame[] = [];
  const ws = { readyState: 1, send: (raw: string) => { const decoded = decodeFrame(raw, { maxFrameBytes: 1 << 21 }); if (decoded.ok) sent.push(decoded.frame); } } as unknown as WebSocket;
  return { ws, sent };
}

function recorder() {
  const events: string[] = [];
  const data: Buffer[] = [];
  const listener: PtyChannelListener = {
    onPending: ({ challengeId }) => void events.push(`pending:${challengeId}`),
    onOpened: (id) => void events.push(`opened:${id}`),
    onData: (bytes) => void data.push(bytes),
    onExit: (code, reason) => void events.push(`exit:${code}:${reason}`),
  };
  return { events, data, listener };
}

/** A machine that answers grant_pty_open the way the daemon does, and keeps its channel end. */
function machine() {
  let state: PtyChannelState | null = null;
  const respond = (frame: UnsignedGrantFrame, grantId = 'grant_1', sessionId = 'pty_1'): MachineResultFrame => {
    if (frame.type !== 'grant_pty_open') throw new Error('not a pty open');
    const eph = createEphemeralX25519();
    const keys = derivePtyChannelKeys({ grantId, sessionId, serverEphPub: frame.ephPub, machineEphPub: eph.publicKeyB64, sharedSecret: eph.agree(frame.ephPub)!, hkdf })!;
    state = openPtyChannel({ sessionId, keys, sends: 'machine_to_server' });
    return { type: 'pty_opened', grantId, sessionId, ephPub: eph.publicKeyB64, sig: 'AAAA' };
  };
  const emit = (body: Parameters<typeof sealNextPtyFrame>[1]) => {
    const sealed = sealNextPtyFrame(state!, body, hmac);
    state = sealed.state;
    return sealed.frame as Extract<PtyStreamFrame, { type: 'pty_data' | 'pty_exit' }>;
  };
  const receive = (frame: Frame) => {
    const accepted = acceptPtyFrame(state!, frame as PtyStreamFrame, hmac);
    state = accepted.state;
    return accepted.verdict;
  };
  return { respond, emit, receive };
}

function setup(reply?: (frame: UnsignedGrantFrame) => MachineResultFrame | Promise<MachineResultFrame>) {
  const socket = fakeSocket();
  const m = machine();
  let lastFrame: UnsignedGrantFrame | null = null;
  const sendGrant = vi.fn(async ({ frame }: { frame: UnsignedGrantFrame }) => {
    lastFrame = frame;
    return reply ? reply(frame) : m.respond(frame);
  });
  const registry = new PtyChannelRegistry({ client: { sendGrant } as never, getAuthorizedConnection: () => socket.ws, newEphemeral: createEphemeralX25519, hkdf, hmac, now: () => Date.now() });
  return { socket, m, sendGrant, registry, lastFrame: () => lastFrame };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('PtyChannelRegistry', () => {
  it('given a machine that opens, should sign a grant_pty_open carrying this instance\'s ephemeral key, report opened, and deliver authenticated output', async () => {
    const t = setup();
    const r = recorder();
    expect(await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener })).toEqual({ kind: 'opened', sessionId: 'pty_1' });
    expect(t.lastFrame()).toMatchObject({ type: 'grant_pty_open', cols: 80, rows: 24, ephPub: expect.any(String) });
    expect(t.sendGrant).toHaveBeenCalledWith(expect.objectContaining({ envId: ENV, principal: PRINCIPAL }));
    expect(r.events).toEqual(['opened:pty_1']);
    expect(t.registry.handleMachineFrame(t.socket.ws, t.m.emit({ type: 'pty_data', dataB64: Buffer.from('$ ').toString('base64') }))).toBe('delivered');
    expect(Buffer.concat(r.data).toString()).toBe('$ ');
    expect(t.registry.handleMachineFrame(t.socket.ws, t.m.emit({ type: 'pty_exit', code: 0 }))).toBe('ended');
    expect(r.events.at(-1)).toBe('exit:0:exited');
    expect(t.registry.liveCount()).toBe(0);
  });

  it('given FORGED output (bad MAC), should refuse it, deliver nothing, end the terminal, and tell the machine to kill it', async () => {
    const t = setup();
    const r = recorder();
    await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
    const genuine = t.m.emit({ type: 'pty_data', dataB64: Buffer.from('ok').toString('base64') });
    const forged = { ...genuine, dataB64: Buffer.from('\u001b]52;c;cGF5bG9hZA==\u0007').toString('base64') };
    expect(t.registry.handleMachineFrame(t.socket.ws, forged)).toBe('refused_bad_mac');
    expect(r.data).toEqual([]);
    expect(r.events.at(-1)).toBe('exit:null:channel_error');
    expect(t.socket.sent.map((f) => f.type)).toEqual(['pty_kill']);
    expect(t.m.receive(t.socket.sent[0]!)).toEqual({ ok: true });
  });

  it('given a REPLAYED output frame, should refuse it out_of_order', async () => {
    const t = setup();
    const r = recorder();
    await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
    const frame = t.m.emit({ type: 'pty_data', dataB64: '' });
    expect(t.registry.handleMachineFrame(t.socket.ws, frame)).toBe('delivered');
    expect(t.registry.handleMachineFrame(t.socket.ws, frame)).toBe('refused_out_of_order');
  });

  it('given output on ANOTHER socket, or for an unknown session while nothing is opening, should drop it untouched', async () => {
    const t = setup();
    const r = recorder();
    await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
    const other = fakeSocket();
    const frame = t.m.emit({ type: 'pty_data', dataB64: '' });
    expect(t.registry.handleMachineFrame(other.ws, frame)).toBe('dropped_wrong_socket');
    expect(t.registry.handleMachineFrame(t.socket.ws, { ...frame, sessionId: 'pty_x' })).toBe('dropped_unknown_session');
    expect(t.registry.handleMachineFrame(t.socket.ws, frame)).toBe('delivered');
  });

  it('should seal input the machine accepts, split at MAX_PTY_CHUNK_BYTES; resize and kill are sealed too', async () => {
    const t = setup();
    const r = recorder();
    await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
    expect(t.registry.write('pty_1', Buffer.alloc(MAX_PTY_CHUNK_BYTES + 1, 0x61))).toBe(true);
    expect(t.registry.resize('pty_1', 120, 40)).toBe(true);
    expect(t.registry.kill('pty_1', 'SIGINT')).toBe(true);
    expect(t.socket.sent.map((f) => f.type)).toEqual(['pty_input', 'pty_input', 'pty_resize', 'pty_kill']);
    for (const frame of t.socket.sent) expect(t.m.receive(frame)).toEqual({ ok: true });
    expect(t.registry.write('pty_nope', Buffer.from('x'))).toBe(false);
  });

  it('close() should hang up (SIGHUP) and forget the terminal', async () => {
    const t = setup();
    const r = recorder();
    await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
    t.registry.close('pty_1');
    expect(t.socket.sent.at(-1)).toMatchObject({ type: 'pty_kill', signal: 'SIGHUP' });
    expect(r.events.at(-1)).toBe('exit:null:closed');
    expect(t.registry.hasSession('pty_1')).toBe(false);
  });

  describe('early frames (output in the same socket read as pty_opened)', () => {
    const b64 = (text: string) => Buffer.from(text).toString('base64');

    it('given output that reaches the registry before the open has attached, should hold it and deliver it in order once the channel exists', async () => {
      const held: string[] = [];
      const t = setup((frame) => {
        const opened = t.m.respond(frame);
        held.push(t.registry.handleMachineFrame(t.socket.ws, t.m.emit({ type: 'pty_data', dataB64: b64('a') })));
        held.push(t.registry.handleMachineFrame(t.socket.ws, t.m.emit({ type: 'pty_data', dataB64: b64('b') })));
        return opened;
      });
      const r = recorder();
      await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
      expect(held).toEqual(['held', 'held']);
      expect(r.events).toEqual(['opened:pty_1']);
      expect(Buffer.concat(r.data).toString()).toBe('ab');
      // The sequence carries on from the held frames: nothing was lost.
      expect(t.registry.handleMachineFrame(t.socket.ws, t.m.emit({ type: 'pty_data', dataB64: b64('c') }))).toBe('delivered');
      expect(Buffer.concat(r.data).toString()).toBe('abc');
    });

    it('given a shell that exits before the open has attached, should end the terminal as exited once it attaches', async () => {
      const t = setup((frame) => {
        const opened = t.m.respond(frame);
        t.registry.handleMachineFrame(t.socket.ws, t.m.emit({ type: 'pty_exit', code: 2 }));
        return opened;
      });
      const r = recorder();
      await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
      expect(r.events).toEqual(['opened:pty_1', 'exit:2:exited']);
      expect(t.registry.liveCount()).toBe(0);
    });

    it('while an open waits for approval on the socket, should hold early frames for at most MAX_EARLY_SESSIONS sessions, and forget them after EARLY_FRAME_TTL_MS', async () => {
      const t = setup(() => ({ type: 'grant_denied', grantId: 'grant_1', reason: 'ask_pending:ch_1', pending: { challengeId: 'ch_1', expiresAt: Date.now() + 600_000, request: { op: 'pty_open', args: [], cwd: '/proj', paths: [], env: {}, timeoutMs: 1, maxBytes: 1, clamped: false } }, sig: 'AAAA' }));
      await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: recorder().listener });
      const frame = { type: 'pty_data' as const, sessionId: 'x', seq: 0, dataB64: '', mac: 'AAAA' };
      for (let i = 0; i < MAX_EARLY_SESSIONS; i += 1) expect(t.registry.handleMachineFrame(t.socket.ws, { ...frame, sessionId: `pty_${i}` })).toBe('held');
      expect(t.registry.handleMachineFrame(t.socket.ws, { ...frame, sessionId: 'pty_over' })).toBe('dropped_unknown_session');
      vi.advanceTimersByTime(EARLY_FRAME_TTL_MS + 1);
      expect(t.registry.handleMachineFrame(t.socket.ws, { ...frame, sessionId: 'pty_over' })).toBe('held');
    });
  });

  describe('stale output and socket loss', () => {
    it('given output from a session this registry just hung up, while an approval waits on the socket, should drop it rather than hold it as early', async () => {
      const ask: MachineResultFrame = { type: 'grant_denied', grantId: 'grant_2', reason: 'ask_pending:ch_9', pending: { challengeId: 'ch_9', expiresAt: Date.now() + 600_000, request: { op: 'pty_open', args: [], cwd: '/proj', paths: [], env: {}, timeoutMs: 1, maxBytes: 1, clamped: false } }, sig: 'AAAA' };
      let first = true;
      const t = setup((frame) => {
        if (!first) return ask;
        first = false;
        return t.m.respond(frame);
      });
      const live = recorder();
      await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: live.listener });
      await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: recorder().listener });
      t.registry.close('pty_1');
      // The shell had not yet handled its SIGHUP.
      expect(t.registry.handleMachineFrame(t.socket.ws, t.m.emit({ type: 'pty_data', dataB64: Buffer.from('late').toString('base64') }))).toBe('dropped_unknown_session');
    });

    it('given an approval kept only for a stream that went away, should not treat the socket as opening', async () => {
      const t = setup(() => ({ type: 'grant_denied', grantId: 'grant_1', reason: 'ask_pending:ch_1', pending: { challengeId: 'ch_1', expiresAt: Date.now() + 600_000, request: { op: 'pty_open', args: [], cwd: '/proj', paths: [], env: {}, timeoutMs: 1, maxBytes: 1, clamped: false } }, sig: 'AAAA' }));
      const r = recorder();
      await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
      t.registry.abandon(r.listener);
      expect(t.registry.handleMachineFrame(t.socket.ws, { type: 'pty_data', sessionId: 'pty_z', seq: 0, dataB64: '', mac: 'AAAA' })).toBe('dropped_unknown_session');
    });

    it('endSocket should end every terminal on that socket — including one a reconnect superseded — and none on another', async () => {
      const t = setup();
      const r = recorder();
      await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
      expect(t.registry.endSocket(fakeSocket().ws, 'disconnected')).toBe(0);
      expect(t.registry.endSocket(t.socket.ws, 'disconnected')).toBe(1);
      expect(r.events.at(-1)).toBe('exit:null:disconnected');
      expect(t.registry.liveCount()).toBe(0);
    });
  });

  it('while an open waits for approval, should hold at most MAX_EARLY_FRAMES_PER_SESSION frames for one session, however empty they are', async () => {
    const t = setup(() => ({ type: 'grant_denied', grantId: 'grant_1', reason: 'ask_pending:ch_1', pending: { challengeId: 'ch_1', expiresAt: Date.now() + 600_000, request: { op: 'pty_open', args: [], cwd: '/proj', paths: [], env: {}, timeoutMs: 1, maxBytes: 1, clamped: false } }, sig: 'AAAA' }));
    await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: recorder().listener });
    const empty = { type: 'pty_data' as const, sessionId: 'pty_flood', seq: 0, dataB64: '', mac: 'AAAA' };
    const verdicts = Array.from({ length: MAX_EARLY_FRAMES_PER_SESSION + 1 }, () => t.registry.handleMachineFrame(t.socket.ws, empty));
    expect(verdicts.filter((v) => v === 'held')).toHaveLength(MAX_EARLY_FRAMES_PER_SESSION);
    expect(verdicts.at(-1)).toBe('dropped_unknown_session');
    expect(t.registry.handleMachineFrame(t.socket.ws, { type: 'pty_exit', sessionId: 'pty_flood', seq: 0, code: 0, mac: 'AAAA' })).toBe('dropped_unknown_session');
  });

  describe('abandon (the stream went away)', () => {
    it('given the stream goes away while the open is in flight, should hang up the terminal the machine opens afterwards', async () => {
      let answer: (reply: MachineResultFrame) => void = () => undefined;
      const t = setup(() => new Promise<MachineResultFrame>((resolve) => { answer = resolve; }));
      const r = recorder();
      const opening = t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
      await vi.waitFor(() => expect(t.sendGrant).toHaveBeenCalled());
      t.registry.abandon(r.listener);
      answer(t.m.respond(t.lastFrame()!));
      expect(await opening).toEqual({ kind: 'ended', reason: 'closed' });
      expect(t.socket.sent.at(-1)).toMatchObject({ type: 'pty_kill', signal: 'SIGHUP' });
      expect(t.m.receive(t.socket.sent.at(-1)!)).toEqual({ ok: true });
      expect(r.events).not.toContain('opened:pty_1');
      expect(t.registry.liveCount()).toBe(0);
    });

    it('should hang up a live terminal whose stream went away', async () => {
      const t = setup();
      const r = recorder();
      await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
      t.registry.abandon(r.listener);
      expect(t.socket.sent.at(-1)).toMatchObject({ type: 'pty_kill', signal: 'SIGHUP' });
      expect(t.registry.liveCount()).toBe(0);
    });
  });

  describe('approval', () => {
    const askPending = (expiresAt: number): MachineResultFrame => ({ type: 'grant_denied', grantId: 'grant_1', reason: 'ask_pending:ch_1', pending: { challengeId: 'ch_1', expiresAt, request: { op: 'pty_open', args: [], cwd: '/proj', paths: [], env: {}, timeoutMs: 1, maxBytes: 1, clamped: false } }, sig: 'AAAA' });

    it('given ask_pending, should report pending; the click\'s verified reply (re-issued with the SAME key) opens the terminal on the waiting stream', async () => {
      const t = setup(() => askPending(Date.now() + 60_000));
      const r = recorder();
      expect(await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener })).toEqual({ kind: 'pending', challengeId: 'ch_1' });
      expect(r.events).toEqual(['pending:ch_1']);
      // The click route re-issues the remembered frame; the machine answers it.
      expect(t.registry.completeApproval('ch_1', t.m.respond(t.lastFrame()!))).toBe(true);
      expect(r.events).toEqual(['pending:ch_1', 'opened:pty_1']);
      expect(t.registry.handleMachineFrame(t.socket.ws, t.m.emit({ type: 'pty_data', dataB64: '' }))).toBe('delivered');
    });

    it('given the stream went away while the terminal waited for approval, should keep the key exchange so the click\'s late open is hung up', async () => {
      const t = setup(() => askPending(Date.now() + 60_000));
      const r = recorder();
      await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
      t.registry.abandon(r.listener);
      expect(t.registry.completeApproval('ch_1', t.m.respond(t.lastFrame()!))).toBe(true);
      await Promise.resolve();
      expect(t.socket.sent.at(-1)).toMatchObject({ type: 'pty_kill', signal: 'SIGHUP' });
      expect(t.m.receive(t.socket.sent.at(-1)!)).toEqual({ ok: true });
      expect(r.events).toEqual(['pending:ch_1', 'exit:null:closed']);
      expect(t.registry.liveCount()).toBe(0);
    });

    it('given a click in flight when the question expires, should keep the key exchange so the machine\'s late open is hung up (SIGHUP)', async () => {
      const t = setup(() => askPending(Date.now() + 1_000));
      const r = recorder();
      await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
      expect(t.registry.beginAnswer('ch_1')).toBe(true);
      vi.advanceTimersByTime(1_001);
      expect(r.events).toEqual(['pending:ch_1', 'exit:null:approval_expired']);
      // The machine accepted the click before expiry; its answer arrives after.
      expect(t.registry.completeApproval('ch_1', t.m.respond(t.lastFrame()!))).toBe(true);
      t.registry.endAnswer('ch_1');
      await Promise.resolve();
      expect(t.socket.sent.at(-1)).toMatchObject({ type: 'pty_kill', signal: 'SIGHUP' });
      expect(t.m.receive(t.socket.sent.at(-1)!)).toEqual({ ok: true });
      expect(t.registry.liveCount()).toBe(0);
    });

    it('given a click that fails after the question expired, should forget the question once that click settles', async () => {
      const t = setup(() => askPending(Date.now() + 1_000));
      const r = recorder();
      await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
      t.registry.beginAnswer('ch_1');
      vi.advanceTimersByTime(1_001);
      t.registry.endAnswer('ch_1');
      expect(t.registry.completeApproval('ch_1', t.m.respond(t.lastFrame()!))).toBe(false);
      expect(t.registry.beginAnswer('ch_1')).toBe(false);
    });

    it('LEN-17: a click the machine answers approval_mismatch did not spend its challenge — the terminal keeps waiting, and a second click opens it', async () => {
      const t = setup(() => askPending(Date.now() + 60_000));
      const r = recorder();
      await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
      expect(t.registry.completeApproval('ch_1', { type: 'grant_denied', grantId: 'grant_2', reason: 'approval_mismatch', sig: 'AAAA' })).toBe(true);
      // Nothing ended: the click route restored the question, so this terminal still waits on it.
      expect(r.events).toEqual(['pending:ch_1']);
      expect(t.registry.beginAnswer('ch_1')).toBe(true);
      // The second click's re-issue is answered by the machine, and the shell opens on THIS terminal's stream.
      expect(t.registry.completeApproval('ch_1', t.m.respond(t.lastFrame()!))).toBe(true);
      t.registry.endAnswer('ch_1');
      await Promise.resolve();
      expect(r.events.at(-1)).not.toMatch(/^exit:/);
      expect(t.registry.liveCount()).toBe(1);
    });

    it('re-review: an approval_mismatch whose question the route could NOT restore (expired in flight, store full) ends the waiting terminal now, not at its timer', async () => {
      const t = setup(() => askPending(Date.now() + 60_000));
      const r = recorder();
      await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
      expect(t.registry.completeApproval('ch_1', { type: 'grant_denied', grantId: 'grant_2', reason: 'approval_mismatch', sig: 'AAAA' }, { restored: false })).toBe(true);
      expect(r.events[0]).toBe('pending:ch_1');
      expect(r.events.at(-1)).toMatch(/^exit:/);
      expect(t.registry.beginAnswer('ch_1')).toBe(false);
    });

    it('a click the machine REFUSED as a decision (declined) ends the waiting terminal', async () => {
      const t = setup(() => askPending(Date.now() + 60_000));
      const r = recorder();
      await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
      expect(t.registry.completeApproval('ch_1', { type: 'grant_denied', grantId: 'grant_2', reason: 'declined', sig: 'AAAA' })).toBe(true);
      expect(r.events).toEqual(['pending:ch_1', 'exit:null:declined']);
    });

    it('LEN-1 rollout: a daemon that predates one-click approvals answers approval_unproven — it used no decision, so the waiting terminal keeps waiting', async () => {
      const t = setup(() => askPending(Date.now() + 60_000));
      const r = recorder();
      await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
      expect(t.registry.completeApproval('ch_1', { type: 'grant_denied', grantId: 'grant_2', reason: 'approval_unproven', sig: 'AAAA' })).toBe(true);
      // Nothing ended: the question still stands for the terminal's own prompt.
      expect(r.events).toEqual(['pending:ch_1']);
      expect(t.registry.beginAnswer('ch_1')).toBe(true);
      t.registry.endAnswer('ch_1');
      // …so a later answer to that same question is still taken.
      expect(t.registry.completeApproval('ch_1', { type: 'grant_denied', grantId: 'grant_2', reason: 'declined', sig: 'AAAA' })).toBe(true);
      expect(r.events).toEqual(['pending:ch_1', 'exit:null:declined']);
    });

    it('given a deny, or the question expiring, should end the waiting terminal', async () => {
      const denied = setup(() => askPending(Date.now() + 60_000));
      const r1 = recorder();
      await denied.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r1.listener });
      expect(denied.registry.denyApproval('ch_1')).toBe(true);
      expect(r1.events.at(-1)).toBe('exit:null:declined');

      const expiring = setup(() => askPending(Date.now() + 1_000));
      const r2 = recorder();
      await expiring.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r2.listener });
      await vi.advanceTimersByTimeAsync(1_001);
      expect(r2.events.at(-1)).toBe('exit:null:approval_expired');
      expect(expiring.registry.completeApproval('ch_1', expiring.m.respond(expiring.lastFrame()!))).toBe(false);
    });
  });

  it('given a bridge refusal (not connected, Stop, policy), should end with the matching reason', async () => {
    for (const [error, reason] of [
      [new EnvBridgeError('not_connected', 'x'), 'not_connected'],
      [new EnvBridgeError('server_denied', 'x', { reason: 'paused' }), 'paused'],
      [new EnvBridgeError('server_denied', 'x', { reason: 'server_denied' }), 'denied'],
      [new EnvBridgeError('desktop_permission_denied', 'x'), 'desktop_permission_denied'],
    ] as const) {
      const t = setup(() => {
        throw error;
      });
      const r = recorder();
      expect(await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener })).toEqual({ kind: 'ended', reason });
      expect(r.events).toEqual([`exit:null:${reason}`]);
    }
  });

  it('given a machine that cannot open terminals (op_not_advertised), should end unsupported', async () => {
    const t = setup(() => ({ type: 'grant_denied', grantId: 'g', reason: 'op_not_advertised', sig: 'AAAA' }));
    const r = recorder();
    expect(await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener })).toEqual({ kind: 'ended', reason: 'unsupported' });
  });

  it('a daemon that predates one-click approvals (approval_unproven) and one with nowhere to ask (ask_unavailable) end with DIFFERENT reasons, so the pane can advise differently for each', async () => {
    // The first is told to update PageSpace on that computer; the second to approve where the daemon itself asks.
    for (const [denial, reason] of [['approval_unproven', 'approval_unproven'], ['ask_unavailable', 'approval_unavailable']] as const) {
      const t = setup(() => ({ type: 'grant_denied', grantId: 'g', reason: denial, sig: 'AAAA' }));
      const r = recorder();
      expect(await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener }), denial).toEqual({ kind: 'ended', reason });
      expect(r.events).toEqual([`exit:null:${reason}`]);
    }
  });

  it('passes a Desktop permission refusal through to the terminal pane', async () => {
    const reason = 'desktop_permission_denied';
    const t = setup(() => ({ type: 'grant_denied', grantId: 'g', reason, sig: 'AAAA' }));
    const r = recorder();
    expect(await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener })).toEqual({ kind: 'ended', reason });
    expect(r.events).toEqual([`exit:null:${reason}`]);
  });

  it('endEnv should end every terminal and every waiting open of that env, and nothing else', async () => {
    const t = setup();
    const r = recorder();
    await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: r.listener });
    expect(t.registry.endEnv('env_other', 'disconnected')).toBe(0);
    expect(t.registry.endEnv(ENV, 'disconnected')).toBe(1);
    expect(r.events.at(-1)).toBe('exit:null:disconnected');
  });
});

describe('whether the owner was asked about a terminal', () => {
  const open = async (reply: ((frame: UnsignedGrantFrame) => MachineResultFrame) | undefined, approvalRequired: boolean) => {
    const t = setup(reply);
    const respond = t.sendGrant.getMockImplementation()!;
    t.sendGrant.mockImplementation(async (input) => {
      (input as { onSigned?: (signed: { approvalRequired: boolean }) => void }).onSigned?.({ approvalRequired });
      return respond(input);
    });
    const onOpened = vi.fn();
    await t.registry.open({ envId: ENV, principal: PRINCIPAL, cols: 80, rows: 24, listener: { ...recorder().listener, onOpened } });
    return { t, onOpened };
  };

  it('should follow the grant when the machine opens at once', async () => {
    expect((await open(undefined, true)).onOpened).toHaveBeenCalledWith('pty_1', true);
    expect((await open(undefined, false)).onOpened).toHaveBeenCalledWith('pty_1', false);
  });

  it('should be true once a waiting terminal is approved', async () => {
    const pending = { type: 'grant_denied', grantId: 'g', reason: 'ask_pending:ch_1', pending: { challengeId: 'ch_1', expiresAt: Date.now() + 60_000 }, sig: 'AAAA' } as unknown as MachineResultFrame;
    const { t, onOpened } = await open(() => pending, false);
    expect(onOpened).not.toHaveBeenCalled();
    t.registry.completeApproval('ch_1', t.m.respond(t.lastFrame()!));
    expect(onOpened).toHaveBeenCalledWith('pty_1', true);
  });
});
