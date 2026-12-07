/**
 * LEN-8 — the server half of the access level: the signed update, its delivery
 * on the AUTHORIZED socket, and the machine's SIGNED acknowledgement as the
 * only proof that a level was applied. Mirrors `pause.test.ts` row for row:
 * every outcome is honest about what the server can and cannot know.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WebSocket } from 'ws';
import { generateKeyPairSync, createPrivateKey, createPublicKey, createHash, sign as nodeSign } from 'node:crypto';

vi.mock('@pagespace/lib/logging/logger-config', () => ({ logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } }));
vi.mock('@/lib/websocket/ws-env-connections', () => ({
  getEnvConnection: vi.fn(), isEnvAuthorized: vi.fn(), getEnvConnectionMetadata: vi.fn(),
  markEnvAccessLevelAcked: vi.fn(), markEnvAccessLevelInFlight: vi.fn(),
}));
vi.mock('@/lib/env-bridge/bridge-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env-bridge/bridge-client')>();
  return { ...actual, getEnvBridgeClient: vi.fn() };
});
vi.mock('@/lib/drive-envs/drive-envs-runtime', () => ({ getDriveEnvStore: vi.fn(), recordEnvEffectiveAccessLevel: vi.fn() }));
vi.mock('@pagespace/lib/auth/env-bridge-signing-key', () => ({ loadServerSigningKeyring: vi.fn() }));

import { encodeAccessLevelForSigning, encodePauseForSigning, encodeResultForSigning, machineResultBindingId, resultHashForFrame, verifyAccessLevel, type AccessLevelFrame, type MachineResultFrame } from '@pagespace/lib/env-bridge/machine-signatures';
import { loadServerSigningKeyring } from '@pagespace/lib/auth/env-bridge-signing-key';
import { parseServerSigningKeyring, type SigningKeyPrimitives } from '@pagespace/lib/env-bridge/server-signing-key';
import type { AccessLevel } from '@pagespace/lib/env-bridge/access-level';
import { getEnvConnection, getEnvConnectionMetadata, isEnvAuthorized, markEnvAccessLevelAcked, markEnvAccessLevelInFlight } from '@/lib/websocket/ws-env-connections';
import { getDriveEnvStore, recordEnvEffectiveAccessLevel } from '@/lib/drive-envs/drive-envs-runtime';
import { getEnvBridgeClient } from '@/lib/env-bridge/bridge-client';
import { envBridgeHash, ed25519Verify } from '@/lib/env-bridge/crypto';
import {
  ACCESS_LEVEL_ACK_TIMEOUT_MS, buildAccessLevelFrame, deliverEnvAccessLevel, notifyMachineOfAccessLevel, productionAccessLevelDeps,
  type AccessLevelAck, type AccessLevelFrameInput, type AccessLevelNotifyDeps,
} from '@/lib/env-bridge/access-level';

// ---- keys -------------------------------------------------------------------
const primitives: SigningKeyPrimitives = {
  importPrivateKey: (pkcs8) => {
    const privateKey = createPrivateKey({ key: Buffer.from(pkcs8), type: 'pkcs8', format: 'der' });
    return { publicKey: new Uint8Array(createPublicKey(privateKey).export({ type: 'spki', format: 'der' })), sign: (m) => new Uint8Array(nodeSign(null, m, privateKey)) };
  },
  hash: (bytes) => createHash('sha256').update(bytes).digest('hex'),
};
const serverRaw = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
const ringVerdict = parseServerSigningKeyring({ single: serverRaw, multi: undefined }, primitives);
if (!ringVerdict.ok) throw new Error('keyring');
const ring = ringVerdict.keyring;
const machine = generateKeyPairSync('ed25519');
const SERVER_PUBLIC_KEY = new Uint8Array(ring.get(ring.current.keyId)!.publicKey);

const ENV = 'env_a';
const ENROLLMENT = 'enr_a';
const NOW = 1_760_000_000_000;
const INPUT: AccessLevelFrameInput = { envId: ENV, enrollmentId: ENROLLMENT, serverKeyId: ring.current.keyId, issuedAt: NOW, level: 'full_access' };

type FakeSocket = WebSocket & { readyState: number };
const socket = (readyState = 1): FakeSocket => ({ readyState, send: vi.fn() } as unknown as FakeSocket);

/** A machine-signed `access_level_result`, exactly as the daemon's result signer builds it. */
function signedAck(body: Omit<AccessLevelAck, 'sig'>, key = machine): AccessLevelAck {
  const unsigned = { ...body, sig: '' } as MachineResultFrame;
  const resultHash = resultHashForFrame(unsigned, envBridgeHash);
  return { ...body, sig: Buffer.from(nodeSign(null, encodeResultForSigning({ grantId: machineResultBindingId(unsigned), resultHash }), key.privateKey)).toString('base64') };
}

/** Deps with every seam recorded, so an outcome can be tied to exactly what was marked, recorded and sent. */
function harness(over: Partial<AccessLevelNotifyDeps> = {}) {
  const ws = socket();
  const calls = {
    inFlight: [] as boolean[], acked: [] as string[], recorded: [] as Array<{ envId: string; acked: string; reported: string }>,
    ackedFor: undefined as AccessLevel | undefined, inFlightNow: false, keyringHas: true,
  };
  const deps: AccessLevelNotifyDeps = {
    getConnection: vi.fn(() => ws),
    isAuthorized: vi.fn(() => true),
    ackedLevel: vi.fn(() => calls.ackedFor),
    inFlight: vi.fn(() => calls.inFlightNow),
    markInFlight: vi.fn((_ws: WebSocket, inFlight: boolean) => { calls.inFlightNow = inFlight; calls.inFlight.push(inFlight); }),
    markAcked: vi.fn((_ws: WebSocket, level: AccessLevel) => { calls.ackedFor = level; calls.acked.push(level); }),
    recordEffective: vi.fn(async (input: { envId: string; acked: string; reported: string }) => { calls.recorded.push(input); }),
    keyring: vi.fn(() => ({ get: (keyId: string) => (calls.keyringHas ? ring.get(keyId) : undefined) ?? null })),
    awaitAck: vi.fn(async () => signedAck({ type: 'access_level_result', envId: ENV, issuedAt: NOW, level: INPUT.level, effectiveLevel: 'full_access', applied: true })),
    timeoutMs: 1_000,
    ...over,
  };
  return { ws, calls, deps };
}

describe('buildAccessLevelFrame — the signed update', () => {
  it('signs {envId, enrollmentId, keyId, issuedAt, level} under the enrollment’s pinned key, in the access-level domain, and the daemon’s verifier accepts it', () => {
    const built = buildAccessLevelFrame(INPUT, ring);
    expect(built.ok).toBe(true);
    if (!built.ok) throw new Error('built');
    expect(built.frame).toMatchObject({ type: 'access_level', issuedAt: NOW, level: 'full_access' });
    expect(built.keyId).toBe(ring.current.keyId);
    // What the daemon does: verify under the key it pinned, bound to this env and this enrollment.
    expect(verifyAccessLevel({ frame: built.frame, envId: ENV, enrollmentId: ENROLLMENT, keyId: ring.current.keyId, issuedAt: NOW, serverPublicKey: SERVER_PUBLIC_KEY, verify: ed25519Verify })).toEqual({ ok: true });
    // Bound to all of it: another env, another enrollment, another issue time, or an edited level all refuse.
    expect(verifyAccessLevel({ frame: built.frame, envId: 'env_other', enrollmentId: ENROLLMENT, keyId: ring.current.keyId, issuedAt: NOW, serverPublicKey: SERVER_PUBLIC_KEY, verify: ed25519Verify })).toMatchObject({ ok: false });
    expect(verifyAccessLevel({ frame: built.frame, envId: ENV, enrollmentId: 'enr_other', keyId: ring.current.keyId, issuedAt: NOW, serverPublicKey: SERVER_PUBLIC_KEY, verify: ed25519Verify })).toMatchObject({ ok: false });
    expect(verifyAccessLevel({ frame: built.frame, envId: ENV, enrollmentId: ENROLLMENT, keyId: ring.current.keyId, issuedAt: NOW + 1, serverPublicKey: SERVER_PUBLIC_KEY, verify: ed25519Verify })).toMatchObject({ ok: false });
    expect(verifyAccessLevel({ frame: { ...built.frame, level: 'files_only' }, envId: ENV, enrollmentId: ENROLLMENT, keyId: ring.current.keyId, issuedAt: NOW, serverPublicKey: SERVER_PUBLIC_KEY, verify: ed25519Verify })).toEqual({ ok: false, reason: 'bad_signature' });
    // The domain is its own: an access-level signature is not a pause or a revoke signature.
    const pauseBytes = encodePauseForSigning({ envId: ENV, enrollmentId: ENROLLMENT, keyId: ring.current.keyId, issuedAt: NOW, pausedAt: NOW });
    expect(Buffer.from(encodeAccessLevelForSigning({ envId: ENV, enrollmentId: ENROLLMENT, keyId: ring.current.keyId, issuedAt: NOW, level: 'full_access' })).equals(Buffer.from(pauseBytes))).toBe(false);
  });

  it('never signs under another key: an unknown key id, or an enrollment that pinned none, is signing_key_unavailable', () => {
    expect(buildAccessLevelFrame({ ...INPUT, serverKeyId: 'other-key' }, ring)).toEqual({ ok: false, reason: 'signing_key_unavailable' });
    expect(buildAccessLevelFrame({ ...INPUT, serverKeyId: null }, ring)).toEqual({ ok: false, reason: 'signing_key_unavailable' });
    expect(buildAccessLevelFrame(INPUT, { get: () => null })).toEqual({ ok: false, reason: 'signing_key_unavailable' });
  });
});

describe('notifyMachineOfAccessLevel — honest about reach', () => {
  it('THE EXIT CRITERION: on the machine’s SIGNED ack the level is marked acknowledged on the socket, the level it says it applies is recorded, and the outcome carries both', async () => {
    const { ws, calls, deps } = harness();
    const outcome = await notifyMachineOfAccessLevel(INPUT, deps);
    expect(outcome).toEqual({ kind: 'acknowledged', level: 'full_access', effectiveLevel: 'full_access' });
    expect(deps.awaitAck).toHaveBeenCalledWith({ envId: ENV, issuedAt: NOW, ws, frame: expect.objectContaining({ type: 'access_level' }), timeoutMs: 1_000 });
    expect(calls.inFlight).toEqual([true, false]);
    expect(calls.acked).toEqual(['full_access']);
    expect(calls.recorded).toEqual([{ envId: ENV, acked: 'full_access', reported: 'full_access' }]);
  });

  it('waits the default deadline when none is given', async () => {
    const { deps } = harness({ timeoutMs: undefined });
    await notifyMachineOfAccessLevel(INPUT, deps);
    expect(deps.awaitAck).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: ACCESS_LEVEL_ACK_TIMEOUT_MS }));
  });

  it('LEN-8: a machine whose own policy LOWERS the level reports the lower one, and that lower one is what gets recorded', async () => {
    const { calls, deps } = harness({ awaitAck: vi.fn(async () => signedAck({ type: 'access_level_result', envId: ENV, issuedAt: NOW, level: 'full_access', effectiveLevel: 'ask_me', applied: true })) });
    expect(await notifyMachineOfAccessLevel(INPUT, deps)).toEqual({ kind: 'acknowledged', level: 'full_access', effectiveLevel: 'ask_me' });
    expect(calls.recorded).toEqual([{ envId: ENV, acked: 'full_access', reported: 'ask_me' }]);
  });

  it('a machine with no usable policy reports null and nothing is recorded as its effective level', async () => {
    const { calls, deps } = harness({ awaitAck: vi.fn(async () => signedAck({ type: 'access_level_result', envId: ENV, issuedAt: NOW, level: 'full_access', effectiveLevel: null, applied: true })) });
    expect(await notifyMachineOfAccessLevel(INPUT, deps)).toMatchObject({ kind: 'acknowledged', effectiveLevel: null });
    expect(deps.recordEffective).not.toHaveBeenCalled();
    expect(calls.acked).toEqual(['full_access']);
  });

  it('a STALE update — the machine answers applied: false — is reported not_applied, and nothing is marked or recorded', async () => {
    const { calls, deps } = harness({ awaitAck: vi.fn(async () => signedAck({ type: 'access_level_result', envId: ENV, issuedAt: NOW, level: 'files_only', effectiveLevel: 'full_access', applied: false })) });
    expect(await notifyMachineOfAccessLevel(INPUT, deps)).toEqual({ kind: 'not_applied', level: 'files_only' });
    expect(calls.acked).toEqual([]);
    expect(deps.recordEffective).not.toHaveBeenCalled();
    expect(calls.inFlight).toEqual([true, false]);
  });

  it('an ack that names a DIFFERENT level than the update is not read as this update’s answer', async () => {
    const { calls, deps } = harness({ awaitAck: vi.fn(async () => signedAck({ type: 'access_level_result', envId: ENV, issuedAt: NOW, level: 'files_only', effectiveLevel: 'files_only', applied: true })) });
    expect(await notifyMachineOfAccessLevel(INPUT, deps)).toEqual({ kind: 'not_applied', level: 'files_only' });
    expect(calls.acked).toEqual([]);
  });

  it('no genuine ack in time (timeout, disconnect) is unacknowledged: nothing marked, and the in-flight guard is released so the next heartbeat retries', async () => {
    const { calls, deps } = harness({ awaitAck: vi.fn(async () => { throw new Error('timeout'); }) });
    expect(await notifyMachineOfAccessLevel(INPUT, deps)).toEqual({ kind: 'unacknowledged', reason: 'timeout' });
    expect(calls.acked).toEqual([]);
    expect(calls.inFlightNow).toBe(false);
    expect(deps.recordEffective).not.toHaveBeenCalled();
  });

  it('this replica holds no live socket (none, or a closing one): nothing is built, sent or marked', async () => {
    for (const connection of [undefined, socket(3)]) {
      const { calls, deps } = harness({ getConnection: vi.fn(() => connection) });
      expect(await notifyMachineOfAccessLevel(INPUT, deps), `socket=${connection?.readyState}`).toEqual({ kind: 'no_live_socket' });
      expect(deps.awaitAck).not.toHaveBeenCalled();
      expect(deps.markInFlight).not.toHaveBeenCalled();
      expect(calls.acked).toEqual([]);
    }
  });

  it('an UNAUTHORIZED socket (hello not yet verified) is never sent a level', async () => {
    const { calls, deps } = harness({ isAuthorized: vi.fn(() => false) });
    expect(await notifyMachineOfAccessLevel(INPUT, deps)).toEqual({ kind: 'unauthorized_socket' });
    expect(deps.awaitAck).not.toHaveBeenCalled();
    expect(calls.acked).toEqual([]);
  });

  it('a machine that already acknowledged THIS level on this socket is sent nothing again', async () => {
    const { deps, calls } = harness();
    calls.ackedFor = 'full_access';
    expect(await notifyMachineOfAccessLevel(INPUT, deps)).toEqual({ kind: 'already_acknowledged' });
    expect(deps.awaitAck).not.toHaveBeenCalled();
    // A different level is a new delivery.
    calls.ackedFor = 'ask_me';
    expect(await notifyMachineOfAccessLevel(INPUT, deps)).toMatchObject({ kind: 'acknowledged' });
  });

  it('one delivery at a time: while one is awaiting its ack, a second caller is turned away', async () => {
    const { deps, calls } = harness();
    calls.inFlightNow = true;
    expect(await notifyMachineOfAccessLevel(INPUT, deps)).toEqual({ kind: 'delivery_in_flight' });
    expect(deps.awaitAck).not.toHaveBeenCalled();
  });

  it('the enrollment pinned a key the ring no longer holds: signing_key_unavailable, and nothing is marked in flight', async () => {
    const { calls, deps } = harness();
    calls.keyringHas = false;
    expect(await notifyMachineOfAccessLevel(INPUT, deps)).toEqual({ kind: 'signing_key_unavailable' });
    expect(deps.markInFlight).not.toHaveBeenCalled();
    expect(deps.awaitAck).not.toHaveBeenCalled();
  });

  it('a failure to RECORD the effective level does not un-acknowledge it: the level is in force on the machine regardless', async () => {
    const { calls, deps } = harness({ recordEffective: vi.fn(async () => { throw new Error('db down'); }) });
    expect(await notifyMachineOfAccessLevel(INPUT, deps)).toMatchObject({ kind: 'acknowledged' });
    expect(calls.acked).toEqual(['full_access']);
  });
});

describe('deliverEnvAccessLevel — what the row carries is what is sent', () => {
  const row = (over: Record<string, unknown> = {}) => ({ envId: ENV, enrollmentId: ENROLLMENT, serverKeyId: ring.current.keyId, revokedAt: null, accessLevel: 'ask_me', ...over });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isEnvAuthorized).mockReturnValue(true);
    vi.mocked(getEnvConnectionMetadata).mockReturnValue({ envId: ENV } as never);
    vi.mocked(recordEnvEffectiveAccessLevel).mockResolvedValue(true);
    vi.mocked(loadServerSigningKeyring).mockReturnValue(ring);
  });

  /**
   * The production seams with only the socket and the machine's answer
   * stubbed: everything between the row and the frame is real. `sent()` is the
   * update the client was asked to put on the socket.
   */
  function live(ack: AccessLevelAck) {
    const ws = socket();
    let frame: AccessLevelFrame | undefined;
    vi.mocked(getEnvConnection).mockReturnValue(ws);
    vi.mocked(isEnvAuthorized).mockReturnValue(true);
    vi.mocked(getEnvBridgeClient).mockReturnValue({ awaitAccessLevelAck: vi.fn(async (input: { frame: AccessLevelFrame }) => { frame = input.frame; return ack; }) } as never);
    return { ws, sent: () => frame };
  }

  it('sends the ROW’s level, signed under the enrollment’s pinned key, and resolves on the machine’s signed ack', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      vi.mocked(getDriveEnvStore).mockResolvedValue({ findLocalByEnvId: vi.fn(async () => row()) } as never);
      const { ws, sent } = live(signedAck({ type: 'access_level_result', envId: ENV, issuedAt: NOW, level: 'ask_me', effectiveLevel: 'ask_me', applied: true }));
      const result = await deliverEnvAccessLevel({ envId: ENV });
      expect(result).toEqual({ ok: true, machine: { kind: 'acknowledged', level: 'ask_me', effectiveLevel: 'ask_me' } });
      // The frame that went out verifies under the pinned key and carries the row's level — not the caller's word.
      const frame = sent();
      if (!frame) throw new Error('no update was sent');
      expect(frame).toMatchObject({ type: 'access_level', level: 'ask_me', issuedAt: NOW });
      expect(verifyAccessLevel({ frame, envId: ENV, enrollmentId: ENROLLMENT, keyId: ring.current.keyId, issuedAt: NOW, serverPublicKey: SERVER_PUBLIC_KEY, verify: ed25519Verify })).toEqual({ ok: true });
      expect(markEnvAccessLevelAcked).toHaveBeenCalledWith(ws, 'ask_me');
      expect(recordEnvEffectiveAccessLevel).toHaveBeenCalledWith({ envId: ENV, acked: 'ask_me', reported: 'ask_me' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a computer with NO level is delivered nothing — null, absent, or a value that is not one of the three', async () => {
    for (const accessLevel of [null, undefined, 'owner']) {
      vi.mocked(getDriveEnvStore).mockResolvedValue({ findLocalByEnvId: vi.fn(async () => row({ accessLevel })) } as never);
      const { sent } = live(signedAck({ type: 'access_level_result', envId: ENV, issuedAt: NOW, level: 'ask_me', effectiveLevel: 'ask_me', applied: true }));
      expect(await deliverEnvAccessLevel({ envId: ENV }), String(accessLevel)).toEqual({ ok: false, reason: 'not_set' });
      expect(sent()).toBeUndefined();
    }
  });

  it('an unknown or a revoked computer is delivered nothing', async () => {
    vi.mocked(getDriveEnvStore).mockResolvedValue({ findLocalByEnvId: vi.fn(async () => null) } as never);
    expect(await deliverEnvAccessLevel({ envId: ENV })).toEqual({ ok: false, reason: 'not_found' });
    vi.mocked(getDriveEnvStore).mockResolvedValue({ findLocalByEnvId: vi.fn(async () => row({ revokedAt: new Date(NOW) })) } as never);
    expect(await deliverEnvAccessLevel({ envId: ENV })).toEqual({ ok: false, reason: 'revoked' });
  });

  it('the production seams are the registry, the ring, the bridge client’s correlation and the store’s record', async () => {
    const ws = socket();
    const ack = signedAck({ type: 'access_level_result', envId: ENV, issuedAt: NOW, level: 'ask_me', effectiveLevel: 'ask_me', applied: true });
    const awaitAck = vi.fn(async () => ack);
    vi.mocked(getEnvBridgeClient).mockReturnValue({ awaitAccessLevelAck: awaitAck } as never);
    const deps = productionAccessLevelDeps();
    deps.markInFlight(ws, true);
    expect(markEnvAccessLevelInFlight).toHaveBeenCalledWith(ws, true);
    deps.markAcked(ws, 'ask_me');
    expect(markEnvAccessLevelAcked).toHaveBeenCalledWith(ws, 'ask_me');
    await deps.recordEffective({ envId: ENV, acked: 'full_access', reported: 'ask_me' });
    expect(recordEnvEffectiveAccessLevel).toHaveBeenCalledWith({ envId: ENV, acked: 'full_access', reported: 'ask_me' });
    const frame: AccessLevelFrame = { type: 'access_level', issuedAt: NOW, level: 'ask_me', sig: 'c2ln' };
    await deps.awaitAck({ envId: ENV, issuedAt: NOW, ws, frame, timeoutMs: 5 });
    expect(awaitAck).toHaveBeenCalledWith({ envId: ENV, issuedAt: NOW, ws, frame, timeoutMs: 5 });
    expect(deps.keyring()).toBe(ring);
  });
});
