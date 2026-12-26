import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { encodeFrame, type Frame } from '@pagespace/lib/env-bridge/frame-codec';
import { ENV_SUPERSEDED_CLOSE_CODE, ENV_SUPERSEDED_CLOSE_REASON } from '@pagespace/lib/env-bridge/bridge-session';
import type { HelloFrame } from '@pagespace/lib/env-bridge/bridge-session';
import { CONNECT_TIMEOUT_MS, createBridgeConnection, PROBE_TIMEOUT_MS, QUIET_BEFORE_PROBE_MS, SESSION_RENEW_MINT_TIMEOUT_MS, SESSION_RENEW_RETRY_MS, type BridgeConnectionDeps, type BridgeSocket } from '../ws-client.js';
import type { AuditEntry } from '../audit-log.js';
import type { DispatchResult } from '../dispatcher.js';

const HELLO: HelloFrame = { type: 'hello', envId: 'env_1', capabilities: { shell: true, pty: false, fs: true, checkpoint: false }, policyDigest: 'd', daemonEpoch: 'ep1', approvals: { complete: true, entries: [] }, sig: 'AAAA' };
const GRANT: Frame = { type: 'grant_exec', grant: { grantId: 'g1' }, sig: 'AAAA', cmd: 'x' };
const PING: Frame = { type: 'ping', ts: 1 };

class FakeSocket extends EventEmitter implements BridgeSocket {
  bufferedAmount = 0;
  readonly sent: string[] = [];
  readyState = 0;
  closed: { code?: number; reason?: string } | null = null;
  terminated = false;
  pings = 0;
  constructor(readonly url: string, readonly headers: Record<string, string>) {
    super();
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
  terminate() {
    this.terminated = true;
  }
  ping() {
    this.pings += 1;
  }
  open() {
    this.readyState = 1;
    this.emit('open');
  }
  receive(frame: Frame | string) {
    this.emit('message', typeof frame === 'string' ? frame : encodeFrame(frame));
  }
  drop(code = 1006, reason = '') {
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason));
  }
}

function harness(overrides: Partial<BridgeConnectionDeps> = {}) {
  const sockets: FakeSocket[] = [];
  const audits: AuditEntry[] = [];
  const handled: Frame[] = [];
  let tokens = 0;
  const deps: BridgeConnectionDeps = {
    url: 'wss://pagespace.test/api/env-bridge/ws?envId=env_1',
    mintToken: vi.fn(async () => `tok_${++tokens}`),
    hello: () => HELLO,
    dispatcher: { onConnect: vi.fn(() => {}), handle: vi.fn(async (frame: Frame): Promise<DispatchResult> => { handled.push(frame); return frame.type === 'ping' ? { kind: 'reply', frame: { type: 'pong', ts: 9 } } : { kind: 'reply', frame: { type: 'grant_denied', grantId: 'g1', reason: 'x', sig: 'AAAA' } }; }) },
    audit: { record: async (entry) => void audits.push(entry) },
    createSocket: (url, headers) => { const s = new FakeSocket(url, headers); sockets.push(s); return s; },
    deleteKey: vi.fn(async () => undefined),
    onRevoked: vi.fn(),
    onSuperseded: vi.fn(),
    log: () => undefined,
    limits: { maxFrameBytes: 1024 * 1024 },
    backoff: { initialMs: 1_000, maxMs: 30_000, expiredRetryMs: 500 },
    idleTimeoutMs: 90_000,
    ...overrides,
  };
  return { deps, sockets, audits, handled, connection: createBridgeConnection(deps), socket: () => sockets[sockets.length - 1]! };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

describe('ws-client — lifted reconnect/backoff/heartbeat; state driven by reduceBridgeSession, effects performed here', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('start: mints a FRESH token, opens the socket with the Bearer header on the env URL, and sends the signed hello as the FIRST frame', async () => {
    const h = harness();
    h.connection.start();
    await flush();
    expect(h.deps.mintToken).toHaveBeenCalledTimes(1);
    expect(h.socket().url).toBe('wss://pagespace.test/api/env-bridge/ws?envId=env_1');
    expect(h.socket().headers).toEqual({ Authorization: 'Bearer tok_1' });
    h.socket().open();
    expect(h.socket().sent).toEqual([encodeFrame(HELLO)]);
    expect(h.connection.status().session).toBe('hello_sent');
  });

  it('R9: a grant arriving BEFORE the hello is acknowledged is rejected by the reducer (audited), never dispatched; the first server ping is the ack and later grants dispatch', async () => {
    const h = harness();
    h.connection.start();
    await flush();
    h.socket().open();
    h.socket().receive(GRANT);
    await flush();
    expect(h.handled).toEqual([]);
    expect(h.audits.at(-1)).toMatchObject({ verdict: 'rejected:not_authorized', op: 'grant_exec' });
    h.socket().receive(PING);
    await flush();
    expect(h.connection.status().session).toBe('authorized');
    expect(h.socket().sent[1]).toBe(encodeFrame({ type: 'pong', ts: 9 }));
    h.socket().receive(GRANT);
    await flush();
    expect(h.handled.map((f) => f.type)).toEqual(['ping', 'grant_exec']);
    expect(h.socket().sent[2]).toContain('grant_denied');
  });

  it('M2: push sends a daemon-originated frame ONLY on an authorized socket; a reply\'s `after` runs once the reply is on the wire; any close fires onSocketClosed', async () => {
    const order: string[] = [];
    const onSocketClosed = vi.fn();
    const DATA: Frame = { type: 'pty_data', sessionId: 'pty_1', seq: 0, dataB64: '', mac: 'AAAA' };
    const h = harness({
      onSocketClosed,
      dispatcher: { onConnect: () => {}, handle: vi.fn(async (frame: Frame): Promise<DispatchResult> => (frame.type === 'ping' ? { kind: 'reply', frame: { type: 'pong', ts: 9 } } : { kind: 'reply', frame: { type: 'grant_denied', grantId: 'g1', reason: 'x', sig: 'AAAA' }, after: () => void order.push(`after:${h.socket().sent.length}`) })) },
    });
    h.connection.start();
    await flush();
    h.socket().open();
    h.connection.push(DATA);
    expect(h.socket().sent).toHaveLength(1); // hello only — not authorized yet, so nothing pushed
    h.socket().receive(PING);
    await flush();
    h.connection.push(DATA);
    expect(h.socket().sent.at(-1)).toBe(encodeFrame(DATA));
    h.socket().receive(GRANT);
    await flush();
    // The reply was the 4th frame sent (hello, pong, pty_data, grant_denied) before `after` ran.
    expect(order).toEqual(['after:4']);
    h.socket().drop(1006);
    expect(onSocketClosed).toHaveBeenCalledTimes(1);
    const sentBefore = h.socket().sent.length;
    h.connection.push(DATA);
    expect(h.socket().sent).toHaveLength(sentBefore);
  });

  it('M2: given a mint that reports the token lifetime, should renew the session IN-BAND shortly before expiry (and again after), never redialling; a plain-string mint never renews', async () => {
    let n = 0;
    const h = harness({ mintToken: vi.fn(async () => ({ token: `tok_${++n}`, expiresInMs: 600_000 })) });
    h.connection.start();
    await flush();
    h.socket().open();
    h.socket().receive(PING);
    await flush();
    await vi.advanceTimersByTimeAsync(600_000 - 60_000 - 1);
    expect(h.socket().sent.some((raw) => raw.includes('session_renew'))).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.socket().sent.at(-1)).toBe(encodeFrame({ type: 'session_renew', token: 'tok_2' }));
    await vi.advanceTimersByTimeAsync(540_000);
    expect(h.socket().sent.at(-1)).toBe(encodeFrame({ type: 'session_renew', token: 'tok_3' }));
    expect(h.sockets).toHaveLength(1);

    const plain = harness();
    plain.connection.start();
    await flush();
    plain.socket().open();
    plain.socket().receive(PING);
    await flush();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(plain.socket().sent.some((raw) => raw.includes('session_renew'))).toBe(false);
  });

  it('M2: given a grant still waiting for its owner when the socket closes, should never start what its late reply opened, and undo it', async () => {
    let approve: (result: DispatchResult) => void = () => undefined;
    const started = vi.fn();
    const abandoned = vi.fn();
    const h = harness({
      dispatcher: {
        onConnect: vi.fn(() => {}),
        handle: vi.fn(async (frame: Frame): Promise<DispatchResult> =>
          frame.type === 'ping' ? { kind: 'reply', frame: { type: 'pong', ts: 9 } } : new Promise<DispatchResult>((resolve) => { approve = resolve; }),
        ),
      },
    });
    h.connection.start();
    await flush();
    h.socket().open();
    h.socket().receive(PING);
    await flush();
    h.socket().receive(GRANT);
    await flush();
    const closedSocket = h.socket();
    closedSocket.drop(1006);
    const sentBefore = closedSocket.sent.length;
    approve({ kind: 'reply', frame: { type: 'pty_opened', grantId: 'g1', sessionId: 'pty_1', ephPub: 'AAAA', sig: 'AAAA' }, after: started, abandon: abandoned });
    await flush();
    expect({ started: started.mock.calls.length, abandoned: abandoned.mock.calls.length, sent: closedSocket.sent.length - sentBefore }).toEqual({ started: 0, abandoned: 1, sent: 0 });
  });

  it('M2: should count a token\'s lifetime from its MINT, so a slow handshake cannot carry the socket past expiry before it renews', async () => {
    let n = 0;
    const h = harness({ mintToken: vi.fn(async () => ({ token: `tok_${++n}`, expiresInMs: 600_000 })) });
    h.connection.start();
    await flush();
    // The handshake takes 25 s, most of what a connect is allowed.
    await vi.advanceTimersByTimeAsync(25_000);
    h.socket().open();
    h.socket().receive(PING);
    await flush();
    await vi.advanceTimersByTimeAsync(600_000 - 60_000 - 25_000 - 1);
    expect(h.socket().sent.some((raw) => raw.includes('session_renew'))).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.socket().sent.at(-1)).toBe(encodeFrame({ type: 'session_renew', token: 'tok_2' }));
  });

  it('M2: should count a token\'s lifetime from when its mint was REQUESTED, so a slow mint response cannot carry the socket past expiry', async () => {
    let n = 0;
    // Each mint takes 15 s to come back (inside the renewal mint bound); the server started the token's clock somewhere inside that.
    const h = harness({ mintToken: vi.fn(() => new Promise<{ token: string; expiresInMs: number }>((resolve) => setTimeout(() => resolve({ token: `tok_${++n}`, expiresInMs: 600_000 }), 15_000))) });
    h.connection.start();
    await vi.advanceTimersByTimeAsync(15_000);
    h.socket().open();
    h.socket().receive(PING);
    await flush();
    // Renewal is requested 60 s before the expiry counted from the REQUEST (t=0): at t=540 s, i.e. 525 s after the ack.
    await vi.advanceTimersByTimeAsync(600_000 - 60_000 - 15_000 - 1);
    expect(h.deps.mintToken).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.deps.mintToken).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.socket().sent.at(-1)).toBe(encodeFrame({ type: 'session_renew', token: 'tok_2' }));
    // The renewal's own 15 s comes off ITS lifetime too: the next request is 540 s after the previous REQUEST (525 s after its response).
    await vi.advanceTimersByTimeAsync(600_000 - 60_000 - 15_000 - 1);
    expect(h.deps.mintToken).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.deps.mintToken).toHaveBeenCalledTimes(3);
  });

  it('M2: given a renewal mint that stalls, should give up on it after SESSION_RENEW_MINT_TIMEOUT_MS and retry, so session_renew still reaches the server before expiry', async () => {
    let n = 0;
    const h = harness({
      mintToken: vi.fn(() => {
        n += 1;
        // The first renewal's mint never answers; every other mint answers at once.
        if (n === 2) return new Promise<{ token: string; expiresInMs: number }>(() => undefined);
        return Promise.resolve({ token: `tok_${n}`, expiresInMs: 600_000 });
      }),
    });
    h.connection.start();
    await flush();
    h.socket().open();
    h.socket().receive(PING);
    await flush();
    // 540 s: the first renewal starts and stalls; 20 s later it is abandoned and a retry is scheduled 15 s on.
    await vi.advanceTimersByTimeAsync(540_000 + SESSION_RENEW_MINT_TIMEOUT_MS + SESSION_RENEW_RETRY_MS);
    const renewal = h.socket().sent.find((raw) => raw.includes('session_renew'));
    expect(renewal).toBe(encodeFrame({ type: 'session_renew', token: 'tok_3' }));
    // …well before the original token's 600 s expiry.
    expect(540_000 + SESSION_RENEW_MINT_TIMEOUT_MS + SESSION_RENEW_RETRY_MS).toBeLessThan(600_000);
  });

  it('M2: backlog reports the live socket\'s unsent bytes (what terminal flow control watches), and 0 with no socket', async () => {
    const h = harness();
    expect(h.connection.backlog()).toBe(0);
    h.connection.start();
    await flush();
    h.socket().bufferedAmount = 4096;
    expect(h.connection.backlog()).toBe(4096);
    h.socket().drop(1006);
    expect(h.connection.backlog()).toBe(0);
  });

  it('R2: a frame that fails decodeFrame is dropped + audited; the process does not throw and the dispatcher is not called', async () => {
    const h = harness();
    h.connection.start();
    await flush();
    h.socket().open();
    h.socket().receive(PING);
    await flush();
    h.socket().receive('{not json');
    h.socket().receive(JSON.stringify({ type: 'sudo', ok: true }));
    h.socket().receive(JSON.stringify({ type: 'grant_exec', grant: {}, sig: '***', cmd: 'x' }));
    await flush();
    expect(h.audits.filter((a) => a.verdict.startsWith('dropped:')).map((a) => a.verdict)).toEqual(['dropped:malformed', 'dropped:unknown_type', 'dropped:bad_base64']);
    expect(h.handled.map((f) => f.type)).toEqual(['ping']);
  });

  it('R7: a verified revoke deletes the key, closes the socket, reports revoked, and NEVER reconnects', async () => {
    const h = harness({ dispatcher: { onConnect: () => {}, handle: async () => ({ kind: 'revoke_verified' }) } });
    h.connection.start();
    await flush();
    h.socket().open();
    h.socket().receive({ type: 'revoke', sig: 'AAAA', issuedAt: 1 });
    await flush();
    expect(h.deps.deleteKey).toHaveBeenCalledTimes(1);
    expect(h.deps.onRevoked).toHaveBeenCalledTimes(1);
    expect(h.socket().closed).toEqual({ code: 1000, reason: 'revoked' });
    expect(h.connection.status().session).toBe('revoked');
    h.socket().drop(1000, 'revoked');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.deps.mintToken).toHaveBeenCalledTimes(1);
  });

  it('R9: server restart → reconnects with exponential backoff (1s, 2s, 4s…), a FRESH token each time, and re-sends hello', async () => {
    const h = harness();
    h.connection.start();
    await flush();
    h.socket().open();
    h.socket().drop();
    await vi.advanceTimersByTimeAsync(999);
    expect(h.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sockets).toHaveLength(2);
    expect(h.socket().headers.Authorization).toBe('Bearer tok_2');
    h.socket().drop();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(h.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sockets).toHaveLength(3);
    h.socket().open();
    expect(h.socket().sent).toEqual([encodeFrame(HELLO)]);
    expect(h.deps.mintToken).toHaveBeenCalledTimes(3);
  });

  it('LEN-8: every NEW socket is announced to the dispatcher before that socket exists — once for the first connect and once more for each reconnect', async () => {
    const h = harness();
    const socketsWhenAnnounced: number[] = [];
    vi.mocked(h.deps.dispatcher.onConnect).mockImplementation(async () => { socketsWhenAnnounced.push(h.sockets.length); });
    h.connection.start();
    await flush();
    h.socket().open();
    h.socket().drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sockets).toHaveLength(2);
    // Announced while no socket yet existed for that connection: nothing can reach the machine ahead of the cap.
    expect(socketsWhenAnnounced).toEqual([0, 1]);
  });

  it('backoff resets after a successful handshake and is capped at maxMs', async () => {
    const h = harness({ backoff: { initialMs: 1_000, maxMs: 2_000, expiredRetryMs: 500 } });
    h.connection.start();
    await flush();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      h.socket().drop();
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(h.sockets).toHaveLength(5);
    h.socket().open();
    h.socket().receive(PING);
    await flush();
    h.socket().drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sockets).toHaveLength(6);
  });

  it('a close whose reason says the token expired reconnects immediately (expiredRetryMs) with backoff reset', async () => {
    const h = harness();
    h.connection.start();
    await flush();
    h.socket().drop(1008, 'Invalid or expired token');
    await vi.advanceTimersByTimeAsync(499);
    expect(h.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sockets).toHaveLength(2);
  });

  it('R8: stop() (Ctrl-C / env disconnect) closes the socket cleanly, cancels any pending reconnect, and the later close event schedules nothing', async () => {
    const h = harness();
    h.connection.start();
    await flush();
    h.socket().open();
    h.connection.stop('interrupted');
    expect(h.socket().closed).toEqual({ code: 1000, reason: 'interrupted' });
    h.socket().drop(1000, 'interrupted');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.connection.status().stopped).toBe(true);
  });

  it('heartbeat watchdog: no server ping within idleTimeoutMs terminates the socket so the backoff reconnect takes over', async () => {
    const h = harness({ idleTimeoutMs: 5_000 });
    h.connection.start();
    await flush();
    h.socket().open();
    h.socket().receive(PING);
    await vi.advanceTimersByTimeAsync(4_000);
    h.socket().receive(PING);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(h.socket().terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.socket().terminated).toBe(true);
  });

  it('P1: a close with the server\'s env_superseded contract (1000 + reason) is TERMINAL — no reconnect, no backoff, onSuperseded fires, status stopped', async () => {
    const h = harness();
    h.connection.start();
    await flush();
    h.socket().open();
    h.socket().receive(PING);
    await flush();
    h.socket().drop(ENV_SUPERSEDED_CLOSE_CODE, ENV_SUPERSEDED_CLOSE_REASON);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.deps.mintToken).toHaveBeenCalledTimes(1);
    expect(h.deps.onSuperseded).toHaveBeenCalledTimes(1);
    expect(h.deps.deleteKey).not.toHaveBeenCalled();
    expect(h.connection.status().stopped).toBe(true);
  });

  it('a plain 1000 close with another reason is still a failure to reconnect from (the contract is code AND reason)', async () => {
    const h = harness();
    h.connection.start();
    await flush();
    h.socket().drop(1000, 'going away');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sockets).toHaveLength(2);
    expect(h.deps.onSuperseded).not.toHaveBeenCalled();
  });

  it('a token mint failure schedules a backoff reconnect instead of crashing', async () => {
    const h = harness({ mintToken: vi.fn(async () => { throw new Error('Challenge refused: rate limited (HTTP 429)'); }) });
    h.connection.start();
    await flush();
    expect(h.sockets).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.deps.mintToken).toHaveBeenCalledTimes(2);
  });

  it('a socket error is logged and does not throw', async () => {
    const lines: string[] = [];
    const h = harness({ log: (line) => void lines.push(line) });
    h.connection.start();
    await flush();
    h.socket().emit('error', new Error('ECONNREFUSED'));
    expect(lines.join('')).toMatch(/ECONNREFUSED/);
  });
});

describe('GA wave 3 — a `paused` dispatch result: the signed ack goes back and the socket STAYS open', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it('should send the pause_result frame and neither close nor delete the key', async () => {
    const ack: Frame = { type: 'pause_result', envId: 'env_1', pausedAt: 5, killed: 1, sig: 'AAAA' };
    const h = harness({ dispatcher: { onConnect: () => {}, handle: async (frame: Frame) => (frame.type === 'pause' ? { kind: 'paused', pausedAt: 5, killed: 1, dropped: 0, frame: ack } : { kind: 'reply', frame: { type: 'pong', ts: 1 } }) } });
    void h.connection.start();
    await flush();
    h.socket().open();
    h.socket().receive({ type: 'ping', ts: 1 });
    await flush();
    const before = h.socket().sent.length;
    h.socket().receive({ type: 'pause', sig: 'AAAA', issuedAt: 1, pausedAt: 5 });
    await flush();
    expect(h.socket().sent.slice(before).map((raw) => JSON.parse(raw).type)).toEqual(['pause_result']);
    expect(h.socket().closed).toBeNull();
    expect(h.deps.deleteKey).not.toHaveBeenCalled();
  });
});

describe('coming back by itself: a connect that hangs, a silent network, sleep', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function authorized(overrides: Partial<BridgeConnectionDeps> = {}) {
    const h = harness(overrides);
    h.connection.start();
    await flush();
    h.socket().open();
    h.socket().receive(PING);
    await flush();
    return h;
  }

  it('a first token request that never answers is given up on and retried', async () => {
    let n = 0;
    const h = harness({ mintToken: vi.fn(() => (++n === 1 ? new Promise<string>(() => undefined) : Promise.resolve(`tok_${n}`))) });
    h.connection.start();
    await vi.advanceTimersByTimeAsync(SESSION_RENEW_MINT_TIMEOUT_MS + 1_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.socket().headers).toEqual({ Authorization: 'Bearer tok_2' });
  });

  it.each(['never opens', 'opens and is never acknowledged'])('a socket that %s is ended after CONNECT_TIMEOUT_MS, and the reconnect takes over', async (how) => {
    const h = harness();
    h.connection.start();
    await flush();
    const first = h.socket();
    if (how !== 'never opens') first.open();
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 1);
    expect(first.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(first.terminated).toBe(true);
    first.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sockets).toHaveLength(2);
  });

  it('an acknowledged connection is not ended by the connect limit', async () => {
    const h = await authorized();
    await vi.advanceTimersByTimeAsync(20_000);
    h.socket().receive(PING);
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS);
    expect(h.socket().terminated).toBe(false);
  });

  it('a connection that goes silent is probed, and ended within a minute when nothing answers', async () => {
    const h = await authorized();
    await vi.advanceTimersByTimeAsync(QUIET_BEFORE_PROBE_MS);
    expect(h.socket().pings).toBe(1);
    expect(h.socket().terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    expect(h.socket().terminated).toBe(true);
    expect(QUIET_BEFORE_PROBE_MS + PROBE_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
  });

  it('a probe that is answered keeps the connection, but only server heartbeats hold it past idleTimeoutMs', async () => {
    const h = await authorized();
    await vi.advanceTimersByTimeAsync(QUIET_BEFORE_PROBE_MS);
    h.socket().emit('pong');
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    expect(h.socket().terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(90_000 - QUIET_BEFORE_PROBE_MS - PROBE_TIMEOUT_MS);
    expect(h.socket().terminated).toBe(true);
  });

  it('after sleep, the connection is probed at once instead of waiting out the silence', async () => {
    const h = await authorized();
    // Timers stood still while the wall clock moved on: what a sleeping computer looks like from inside.
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.socket().pings).toBe(1);
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    expect(h.socket().terminated).toBe(true);
  });

  it('after sleep, a waiting reconnect happens at once and the backoff starts over', async () => {
    const h = harness({ mintToken: vi.fn(async () => { throw new Error('offline'); }) });
    h.connection.start();
    await vi.advanceTimersByTimeAsync(31_500); // 1+2+4+8+16 s: the next try is 30 s away
    const before = vi.mocked(h.deps.mintToken).mock.calls.length;
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.mocked(h.deps.mintToken).mock.calls.length).toBeGreaterThan(before);
    expect(h.connection.status().attempts).toBeLessThanOrEqual(3);
  });

  it('after stop, waking up connects nothing', async () => {
    const h = await authorized();
    h.connection.stop('interrupted');
    h.socket().drop(1000, 'interrupted');
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.socket().pings).toBe(0);
  });
});
