/**
 * [D-2] — the per-session PTY channel. Real X25519 / HKDF / HMAC from
 * `node:crypto` are injected, exactly as the daemon and apps/web inject them.
 * Matrix: both ends derive the same keys; the keys bind grant, session and
 * both public keys; a low-order/garbage exchange yields no keys; every
 * tampered, replayed, dropped, reordered, cross-session or cross-direction
 * frame is refused for its stated reason, and a refusal never advances state.
 */
import { describe, it, expect } from 'vitest';
import { createHmac, diffieHellman, generateKeyPairSync, hkdfSync, createPublicKey, type KeyObject } from 'node:crypto';
import {
  acceptPtyFrame,
  derivePtyChannelKeys,
  decodeX25519PublicKey,
  isPtyStreamFrame,
  openPtyChannel,
  ptyFrameDirection,
  ptyFrameMacPayload,
  sealNextPtyFrame,
  sealPtyFrame,
  verifyPtyFrame,
  type HkdfSha256,
  type HmacSha256,
  type PtyChannelKeys,
  type PtyStreamFrame,
} from '../pty-channel';

const hkdf: HkdfSha256 = (ikm, salt, info, length) => new Uint8Array(hkdfSync('sha256', ikm, salt, info, length));
const hmac: HmacSha256 = (key, message) => new Uint8Array(createHmac('sha256', key).update(message).digest());

function ephemeral() {
  const pair = generateKeyPairSync('x25519');
  const jwk = pair.publicKey.export({ format: 'jwk' });
  const raw = Buffer.from(jwk.x as string, 'base64url');
  return { privateKey: pair.privateKey, pubB64: raw.toString('base64') };
}

function agree(privateKey: KeyObject, peerPubB64: string): Uint8Array {
  const x = Buffer.from(peerPubB64, 'base64').toString('base64url');
  const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x }, format: 'jwk' });
  return new Uint8Array(diffieHellman({ privateKey, publicKey }));
}

function handshake(grantId = 'g1', sessionId = 'pty_1') {
  const server = ephemeral();
  const machine = ephemeral();
  const serverKeys = derivePtyChannelKeys({ grantId, sessionId, serverEphPub: server.pubB64, machineEphPub: machine.pubB64, sharedSecret: agree(server.privateKey, machine.pubB64), hkdf });
  const machineKeys = derivePtyChannelKeys({ grantId, sessionId, serverEphPub: server.pubB64, machineEphPub: machine.pubB64, sharedSecret: agree(machine.privateKey, server.pubB64), hkdf });
  return { server, machine, serverKeys: serverKeys!, machineKeys: machineKeys! };
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

describe('derivePtyChannelKeys', () => {
  it('given both ends of one exchange, should derive identical keys, distinct per direction', () => {
    const { serverKeys, machineKeys } = handshake();
    expect(hex(serverKeys.machineToServer)).toBe(hex(machineKeys.machineToServer));
    expect(hex(serverKeys.serverToMachine)).toBe(hex(machineKeys.serverToMachine));
    expect(hex(serverKeys.machineToServer)).not.toBe(hex(serverKeys.serverToMachine));
    expect(serverKeys.machineToServer.length).toBe(32);
  });

  it('given the same shared secret under another grant, session, or swapped public key, should derive different keys (the salt binds the transcript)', () => {
    const server = ephemeral();
    const machine = ephemeral();
    const secret = agree(server.privateKey, machine.pubB64);
    const base = { grantId: 'g1', sessionId: 'pty_1', serverEphPub: server.pubB64, machineEphPub: machine.pubB64, sharedSecret: secret, hkdf };
    const reference = hex(derivePtyChannelKeys(base)!.machineToServer);
    expect(hex(derivePtyChannelKeys({ ...base, grantId: 'g2' })!.machineToServer)).not.toBe(reference);
    expect(hex(derivePtyChannelKeys({ ...base, sessionId: 'pty_2' })!.machineToServer)).not.toBe(reference);
    expect(hex(derivePtyChannelKeys({ ...base, serverEphPub: machine.pubB64, machineEphPub: server.pubB64 })!.machineToServer)).not.toBe(reference);
  });

  it.each<[string, Partial<Parameters<typeof derivePtyChannelKeys>[0]>]>([
    ['an all-zero shared secret (low-order point)', { sharedSecret: new Uint8Array(32) }],
    ['a short shared secret', { sharedSecret: new Uint8Array(16).fill(1) }],
    ['a server key that is not 32 bytes', { serverEphPub: Buffer.alloc(31, 1).toString('base64') }],
    ['a machine key that is not base64', { machineEphPub: '!!!' }],
    ['an empty grant id', { grantId: '' }],
    ['an empty session id', { sessionId: '' }],
  ])('given %s, should derive NO keys', (_label, override) => {
    const { server, machine } = handshake();
    const base = { grantId: 'g1', sessionId: 'pty_1', serverEphPub: server.pubB64, machineEphPub: machine.pubB64, sharedSecret: new Uint8Array(32).fill(3), hkdf };
    expect(derivePtyChannelKeys({ ...base, ...override })).toBeNull();
  });

  it('decodeX25519PublicKey should accept exactly a 32-byte base64 key', () => {
    expect(decodeX25519PublicKey(Buffer.alloc(32, 1).toString('base64'))?.length).toBe(32);
    expect(decodeX25519PublicKey(Buffer.alloc(33, 1).toString('base64'))).toBeNull();
    expect(decodeX25519PublicKey('')).toBeNull();
  });
});

describe('frame MACs', () => {
  const { serverKeys, machineKeys } = handshake();
  const data = (seq: number, dataB64 = Buffer.from('ls\r\n').toString('base64')) => sealPtyFrame({ type: 'pty_data', sessionId: 'pty_1', seq, dataB64 }, machineKeys, hmac);

  it('given a frame sealed by the machine, should verify on the server', () => {
    expect(verifyPtyFrame({ frame: data(0), sessionId: 'pty_1', keys: serverKeys, expectedSeq: 0, hmac })).toEqual({ ok: true });
  });

  it.each<[string, (frame: PtyStreamFrame) => PtyStreamFrame]>([
    ['the data edited', (f) => ({ ...f, dataB64: Buffer.from('rm -rf ~\r').toString('base64') }) as PtyStreamFrame],
    ['the seq edited', (f) => ({ ...f, seq: 5 })],
    ['the type turned into an exit', (f) => ({ type: 'pty_exit', sessionId: f.sessionId, seq: f.seq, code: 0, mac: f.mac })],
    ['the mac replaced by a valid MAC under the other direction key', (f) => sealPtyFrame({ type: 'pty_data', sessionId: 'pty_1', seq: 0, dataB64: (f as Extract<PtyStreamFrame, { type: 'pty_data' }>).dataB64 }, { machineToServer: serverKeys.serverToMachine, serverToMachine: serverKeys.serverToMachine }, hmac)],
  ])('given %s, should deny bad_mac', (_label, tamper) => {
    expect(verifyPtyFrame({ frame: tamper(data(0)), sessionId: 'pty_1', keys: serverKeys, expectedSeq: 0, hmac })).toEqual({ ok: false, reason: 'bad_mac' });
  });

  it('given a frame from another session, should deny wrong_session before any crypto', () => {
    expect(verifyPtyFrame({ frame: data(0), sessionId: 'pty_other', keys: serverKeys, expectedSeq: 0, hmac })).toEqual({ ok: false, reason: 'wrong_session' });
  });

  it('given a frame sealed under ANOTHER session\'s keys (same session id), should deny bad_mac', () => {
    const other = handshake();
    const forged = sealPtyFrame({ type: 'pty_data', sessionId: 'pty_1', seq: 0, dataB64: '' }, other.machineKeys, hmac);
    expect(verifyPtyFrame({ frame: forged, sessionId: 'pty_1', keys: serverKeys, expectedSeq: 0, hmac })).toEqual({ ok: false, reason: 'bad_mac' });
  });

  it('given a genuine frame at the wrong position, should deny out_of_order (replay / drop / reorder)', () => {
    expect(verifyPtyFrame({ frame: data(0), sessionId: 'pty_1', keys: serverKeys, expectedSeq: 1, hmac })).toEqual({ ok: false, reason: 'out_of_order' });
    expect(verifyPtyFrame({ frame: data(2), sessionId: 'pty_1', keys: serverKeys, expectedSeq: 1, hmac })).toEqual({ ok: false, reason: 'out_of_order' });
  });

  it('given a mac that is not base64, should deny malformed', () => {
    expect(verifyPtyFrame({ frame: { ...data(0), mac: '!!' }, sessionId: 'pty_1', keys: serverKeys, expectedSeq: 0, hmac })).toEqual({ ok: false, reason: 'malformed' });
  });

  it('should keep an absent kill signal distinct from any named one in the MAC payload', () => {
    const absent = Buffer.from(ptyFrameMacPayload({ type: 'pty_kill', sessionId: 's', seq: 0 })).toString();
    const named = Buffer.from(ptyFrameMacPayload({ type: 'pty_kill', sessionId: 's', seq: 0, signal: 'SIGTERM' })).toString();
    expect(absent).toContain('"signal":null');
    expect(absent).not.toBe(named);
  });

  it('should classify direction and stream membership exactly', () => {
    expect(ptyFrameDirection('pty_data')).toBe('machine_to_server');
    expect(ptyFrameDirection('pty_exit')).toBe('machine_to_server');
    expect(ptyFrameDirection('pty_input')).toBe('server_to_machine');
    expect(ptyFrameDirection('pty_resize')).toBe('server_to_machine');
    expect(ptyFrameDirection('pty_kill')).toBe('server_to_machine');
    expect(isPtyStreamFrame({ type: 'pty_opened', grantId: 'g', sessionId: 's', ephPub: '', sig: '' })).toBe(false);
    expect(isPtyStreamFrame({ type: 'ping', ts: 1 })).toBe(false);
  });
});

describe('channel state', () => {
  function pair(): { server: ReturnType<typeof openPtyChannel>; machine: ReturnType<typeof openPtyChannel>; keys: PtyChannelKeys } {
    const { serverKeys, machineKeys } = handshake();
    return {
      server: openPtyChannel({ sessionId: 'pty_1', keys: serverKeys, sends: 'server_to_machine' }),
      machine: openPtyChannel({ sessionId: 'pty_1', keys: machineKeys, sends: 'machine_to_server' }),
      keys: serverKeys,
    };
  }

  it('given a full two-way exchange, should stamp 0,1,2… per direction and accept each in turn', () => {
    let { server, machine } = pair();
    const input = sealNextPtyFrame(server, { type: 'pty_input', dataB64: Buffer.from('ls\r').toString('base64') }, hmac);
    server = input.state;
    const resize = sealNextPtyFrame(server, { type: 'pty_resize', cols: 120, rows: 40 }, hmac);
    server = resize.state;
    expect([input.frame.seq, resize.frame.seq]).toEqual([0, 1]);
    for (const frame of [input.frame, resize.frame]) {
      const accepted = acceptPtyFrame(machine, frame, hmac);
      expect(accepted.verdict).toEqual({ ok: true });
      machine = accepted.state;
    }
    const out = sealNextPtyFrame(machine, { type: 'pty_data', dataB64: '' }, hmac);
    const exit = sealNextPtyFrame(out.state, { type: 'pty_exit', code: 0 }, hmac);
    expect([out.frame.seq, exit.frame.seq]).toEqual([0, 1]);
    const first = acceptPtyFrame(server, out.frame, hmac);
    const second = acceptPtyFrame(first.state, exit.frame, hmac);
    expect(second.verdict).toEqual({ ok: true });
    expect(second.state.nextRecvSeq).toBe(2);
  });

  it('given a replay of an accepted frame, should deny out_of_order and NOT advance', () => {
    const { server, machine } = pair();
    const sent = sealNextPtyFrame(server, { type: 'pty_input', dataB64: '' }, hmac);
    const once = acceptPtyFrame(machine, sent.frame, hmac);
    const again = acceptPtyFrame(once.state, sent.frame, hmac);
    expect(again.verdict).toEqual({ ok: false, reason: 'out_of_order' });
    expect(again.state).toBe(once.state);
  });

  it('given a frame of this end\'s OWN sending direction reflected back at it, should refuse it', () => {
    const { server } = pair();
    const sent = sealNextPtyFrame(server, { type: 'pty_input', dataB64: '' }, hmac);
    expect(acceptPtyFrame(sent.state, sent.frame, hmac).verdict).toEqual({ ok: false, reason: 'bad_mac' });
  });

  it('should refuse to seal a frame that travels the other way (programming error)', () => {
    const { server } = pair();
    expect(() => sealNextPtyFrame(server, { type: 'pty_data', dataB64: '' }, hmac)).toThrow(/does not travel/);
  });
});
