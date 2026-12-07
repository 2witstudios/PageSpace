/**
 * The bridge client: one granted request end to end against fake sockets and
 * fake timers. The exit-criterion row lives here — a result whose machine
 * signature does not verify is NOT delivered, the pending request fails with
 * a typed `unverified_result`, and nothing the machine sent reaches the caller.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { WebSocket } from 'ws';
import { generateKeyPairSync, createPrivateKey, createPublicKey, createHash, sign as nodeSign } from 'node:crypto';

vi.mock('@pagespace/lib/logging/logger-config', () => ({ logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } }));
vi.mock('@/lib/websocket/ws-env-connections', () => ({ getAuthorizedEnvConnection: vi.fn(), getEnvConnectionMetadata: vi.fn(), onEnvConnectionLost: vi.fn() }));
vi.mock('@pagespace/lib/auth/env-bridge-signing-key', () => ({ loadServerSigningKeyring: vi.fn() }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ audit: vi.fn(), auditRequest: vi.fn() }));
vi.mock('@/lib/drive-envs/drive-envs-runtime', () => ({ getDriveEnvStore: vi.fn() }));

import { decodeFrame, type Frame } from '@pagespace/lib/env-bridge/frame-codec';
import { createMemoryNonceStore, verifyGrant } from '@pagespace/lib/env-bridge/grant';
import { grantRequestForFrame } from '@pagespace/lib/env-bridge/grant-args';
import { ed25519Verify } from '../crypto';
import { encodeResultForSigning, machineResultBindingId, resultHashForFrame, type MachineResultFrame } from '@pagespace/lib/env-bridge/machine-signatures';
import { parseServerSigningKeyring, type SigningKeyPrimitives } from '@pagespace/lib/env-bridge/server-signing-key';
import { DEFAULT_TIMEOUT_DEFAULTS } from '@pagespace/lib/env-bridge/resolve-timeout';
import { RequestCorrelator } from '../correlator';
import { EnvBridgeClient, EnvBridgeError, approvalRequiredFor, exceptionForAgent, storedExceptions, type EnvBridgeClientDeps, type EnvSocketFacts, type SigningSibling } from '../bridge-client';
import { askingAgentForConversation } from '@/lib/drive-envs/asking-agent';
import { accessLevelBindingId, encodeAccessLevelForSigning, verifyAccessLevel, type AccessLevelFrame } from '@pagespace/lib/env-bridge/machine-signatures';
import { envBridgeHash } from '../crypto';
import { verifyResultFromMachine } from '../result-verifier';
import type { DriveEnvGrantAuditRecord, GrantAuditRefusalInput, GrantAuditResultInput, GrantAuditSignInput } from '@pagespace/lib/services/drive-envs/grant-audit-store';

const primitives: SigningKeyPrimitives = {
  importPrivateKey: (pkcs8) => {
    const privateKey = createPrivateKey({ key: Buffer.from(pkcs8), type: 'pkcs8', format: 'der' });
    return { publicKey: new Uint8Array(createPublicKey(privateKey).export({ type: 'spki', format: 'der' })), sign: (m) => new Uint8Array(nodeSign(null, m, privateKey)) };
  },
  hash: (bytes) => createHash('sha256').update(bytes).digest('hex'),
};
const serverRaw = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
const ringVerdict = parseServerSigningKeyring({ single: serverRaw, multi: undefined }, primitives);
if (!ringVerdict.ok) throw new Error('ring');
const ring = ringVerdict.keyring;
const machine = generateKeyPairSync('ed25519');
const rogue = generateKeyPairSync('ed25519');
const machinePublicKey = machine.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

type FakeSocket = WebSocket & { readyState: number; sent: string[] };
function socket(): FakeSocket {
  const sent: string[] = [];
  return { readyState: 1, sent, send: (data: string) => sent.push(data), close: vi.fn(), on: vi.fn() } as unknown as FakeSocket;
}

const principal = { userId: 'user-1', sessionId: 'sess-1', conversationId: 'conv-1' };
const flushPromises = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};
/**
 * For a grant that waits on something before it is signed (an assistant check, an agent lookup, a
 * replay hold): the chokepoint reads the row once more after that wait, which takes more microtasks
 * than `flushPromises` allows. Bounded, and no real timers, so it is safe beside the fake-timer tests.
 */
const drain = async () => {
  for (let i = 0; i < 20; i += 1) await flushPromises();
};

/** Distributive: `Omit` over the union would collapse it to the common keys. */
type UnsignedResult<T = MachineResultFrame> = T extends unknown ? Omit<T, 'sig'> : never;

function signedResult(body: UnsignedResult, key = machine): MachineResultFrame {
  const resultHash = resultHashForFrame({ ...body, sig: '' } as MachineResultFrame, envBridgeHash);
  return { ...body, sig: Buffer.from(nodeSign(null, encodeResultForSigning({ grantId: machineResultBindingId({ ...body, sig: '' } as MachineResultFrame), resultHash }), key.privateKey)).toString('base64') } as MachineResultFrame;
}

describe('EnvBridgeClient', () => {
  let counter: number;
  let sockets: Map<string, FakeSocket>;
  let facts: Map<FakeSocket, EnvSocketFacts>;
  let unverified: Array<{ envId: string; grantId: string; reason: string }>;
  let client: EnvBridgeClient;
  let correlator: RequestCorrelator<MachineResultFrame>;
  /** The sibling `sendGrant` consults BEFORE signing; tests override per env. */
  let siblings: Map<string, SigningSibling | null>;
  let flagEnabled: boolean;
  let keyGet: ReturnType<typeof vi.fn>;
  let signRefusals: Array<{ envId: string; op: string; reason: string; userId: string }>;
  /** The server-side audit (GA wave 3): every write the client makes, in order, and a switch that makes the sign-time write fail. */
  let auditWrites: Array<{ kind: 'sign'; input: GrantAuditSignInput } | { kind: 'refusal'; input: GrantAuditRefusalInput } | { kind: 'result'; input: GrantAuditResultInput }>;
  let auditRows: Map<string, DriveEnvGrantAuditRecord>;
  let auditSignFails: boolean;
  let auditWait: Promise<void> | undefined;
  let activity: Array<{ ownerId: string; grantId: string | null; verdict: string; resultAt: Date | null }>;
  const auditRow = (over: Partial<DriveEnvGrantAuditRecord>): DriveEnvGrantAuditRecord => ({ id: 'row', envId: 'env-1', grantId: null, userId: 'user-1', sessionId: 'sess-1', conversationId: 'conv-1', op: 'exec', argsHash: '', summary: '', verdict: 'signed', exitCode: null, challengeId: null, approvalScope: null, ts: new Date(0), resultAt: null, ...over });

  function connect(envId: string, over: Partial<EnvSocketFacts> = {}): FakeSocket {
    const ws = socket();
    sockets.set(envId, ws);
    facts.set(ws, { envId, machinePublicKey, serverKeyId: ring.current.keyId, ...over });
    return ws;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    counter = 0;
    sockets = new Map();
    facts = new Map();
    unverified = [];
    siblings = new Map();
    flagEnabled = true;
    signRefusals = [];
    auditWrites = [];
    auditRows = new Map();
    auditSignFails = false;
    auditWait = undefined;
    activity = [];
    keyGet = vi.fn((keyId: string) => ring.get(keyId));
    correlator = new RequestCorrelator<MachineResultFrame>();
    const deps: EnvBridgeClientDeps = {
      correlator,
      getAuthorizedConnection: (envId) => sockets.get(envId),
      getSocketFacts: (ws) => facts.get(ws as FakeSocket),
      keyring: () => ({ get: keyGet as (keyId: string) => ReturnType<typeof ring.get> }),
      // Default: an enrolled, live sibling that allows every op — every existing row keeps its meaning.
      findLocalByEnvId: async (envId) => (siblings.has(envId) ? siblings.get(envId)! : { ownerId: 'owner-1', pausedAt: null, revokedAt: null, serverPolicy: { ops: ['exec', 'fs_read', 'fs_write', 'pty_open'], checkpoint: false } }),
      flagEnabled: () => flagEnabled,
      onSignRefused: (info) => signRefusals.push({ envId: info.envId, op: info.op, reason: info.reason, userId: info.principal.userId }),
      now: () => 1_760_000_000_000,
      ids: { grantId: () => `g-${++counter}`, nonce: () => `n-${counter}` },
      onUnverified: (info) => unverified.push({ envId: info.envId, grantId: info.grantId, reason: info.reason }),
      grantAudit: {
        async recordSign(input) {
          if (auditSignFails) throw new Error('audit db down');
          auditWrites.push({ kind: 'sign', input });
          if (auditWait) await auditWait;
          const row = auditRow({ envId: input.envId, grantId: input.grantId, op: input.op, argsHash: input.argsHash, summary: input.summary, verdict: 'signed', challengeId: input.approval?.challengeId ?? null, approvalScope: input.approval?.scope ?? null, ts: input.now });
          auditRows.set(input.grantId, row);
          return row;
        },
        async recordRefusal(input) {
          auditWrites.push({ kind: 'refusal', input });
          return auditRow({ envId: input.envId, op: input.op, argsHash: input.argsHash, summary: input.summary, verdict: `refused:${input.reason}`, ts: input.now, resultAt: input.now });
        },
        async recordResult(input) {
          auditWrites.push({ kind: 'result', input });
          const row = auditRows.get(input.grantId);
          if (!row || row.resultAt !== null) return null;
          const updated = { ...row, verdict: input.verdict, exitCode: input.exitCode, resultAt: input.now };
          auditRows.set(input.grantId, updated);
          return updated;
        },
      },
      onActivity: (row, ownerId) => activity.push({ ownerId, grantId: row.grantId, verdict: row.verdict, resultAt: row.resultAt }),
    };
    client = new EnvBridgeClient(deps);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function sentFrame(ws: FakeSocket, index = 0): Frame {
    const decoded = decodeFrame(ws.sent[index]!, { maxFrameBytes: 1024 * 1024 });
    if (!decoded.ok) throw new Error(decoded.reason);
    return decoded.frame;
  }

  it('given an authorized socket, should sign the grant with the pinned key and send the encoded frame over THAT socket', async () => {
    const ws = connect('env-1');
    const pending = client.sendGrant({ envId: 'env-1', frame: { type: 'grant_fs_read', paths: ['/a'] }, principal });
    await flushPromises();
    pending.catch(() => {});
    expect(ws.sent).toHaveLength(1);
    const frame = sentFrame(ws);
    expect(frame.type).toBe('grant_fs_read');
    if (frame.type !== 'grant_fs_read') throw new Error('type');
    expect(frame.grant).toMatchObject({ grantId: 'g-1', envId: 'env-1', op: 'fs_read', principal });
    expect(frame.sig.length).toBeGreaterThan(0);
    expect(client.pendingCountForEnv('env-1')).toBe(1);
  });

  it('given a result signed by the pinned machine key, should deliver it to the caller', async () => {
    const ws = connect('env-1');
    const pending = client.sendGrant({ envId: 'env-1', frame: { type: 'grant_exec', cmd: 'ls' }, principal });
    await flushPromises();
    const result = signedResult({ type: 'exec_result', grantId: 'g-1', exitCode: 0, stdoutB64: 'b2s=', stderrB64: '', truncated: false });
    expect(client.handleMachineResult(ws, result)).toBe('delivered');
    await expect(pending).resolves.toEqual(result);
    expect(unverified).toEqual([]);
  });

  describe('GA wave 2 — the pending click', () => {
    const PENDING = { challengeId: 'ch_1', expiresAt: 1_760_000_030_000, request: { op: 'exec' as const, cmd: 'ls', args: [], cwd: '/p', paths: [], env: {}, timeoutMs: 1000, maxBytes: 1024, clamped: false } };

    it('given the machine answers ask_pending:<id> with a signed frozen request, should deliver it AND remember what re-issuing needs under that id, for the grant\'s exp', async () => {
      const store = { entries: [] as unknown[], remember: vi.fn((entry: unknown) => { store.entries.push(entry); return true; }), get: vi.fn(), take: vi.fn(), evictExpired: vi.fn(), size: () => store.entries.length };
      const c = new EnvBridgeClient({ ...(client as unknown as { deps: EnvBridgeClientDeps }).deps, pendingApprovals: store });
      const ws = connect('env-1');
      const frame = { type: 'grant_exec' as const, cmd: 'ls', cwd: '/p' };
      const pending = c.sendGrant({ envId: 'env-1', frame, principal });
      await flushPromises();
      const denied = signedResult({ type: 'grant_denied', grantId: 'g-1', reason: 'ask_pending:ch_1', pending: PENDING });
      expect(c.handleMachineResult(ws, denied)).toBe('delivered');
      await expect(pending).resolves.toEqual(denied);
      expect(store.remember).toHaveBeenCalledTimes(1);
      expect(store.entries[0]).toMatchObject({ challengeId: 'ch_1', envId: 'env-1', frame, principal, expiresAt: 1_760_000_060_000, pending: PENDING });
    });

    it('given an ask_pending whose reason id and pending id disagree, or with no pending body, should deliver but remember NOTHING', async () => {
      const store = { remember: vi.fn(() => true), get: vi.fn(), take: vi.fn(), evictExpired: vi.fn(), size: () => 0 };
      const c = new EnvBridgeClient({ ...(client as unknown as { deps: EnvBridgeClientDeps }).deps, pendingApprovals: store });
      const ws = connect('env-1');
      const p1 = c.sendGrant({ envId: 'env-1', frame: { type: 'grant_exec', cmd: 'ls' }, principal });
      await flushPromises();
      c.handleMachineResult(ws, signedResult({ type: 'grant_denied', grantId: 'g-1', reason: 'ask_pending:ch_other', pending: PENDING }));
      await p1;
      const p2 = c.sendGrant({ envId: 'env-1', frame: { type: 'grant_exec', cmd: 'ls' }, principal });
      await flushPromises();
      c.handleMachineResult(ws, signedResult({ type: 'grant_denied', grantId: 'g-2', reason: 'ask_pending:ch_1' }));
      await p2;
      expect(store.remember).not.toHaveBeenCalled();
    });

    it('given an approvalIntent, should sign it INTO the grant on the wire (the daemon verifies it with the pinned key)', async () => {
      const ws = connect('env-1');
      const intent = { challengeId: 'ch_1', scope: '30d' as const, expiresAt: 1_760_000_030_000 };
      const pending = client.sendGrant({ envId: 'env-1', frame: { type: 'grant_exec', cmd: 'ls' }, principal, approvalIntent: intent });
      await flushPromises();
      pending.catch(() => {});
      const frame = sentFrame(ws);
      if (frame.type !== 'grant_exec') throw new Error('type');
      expect(frame.grant).toMatchObject({ approvalIntent: intent });
      // Under the pinned key: the daemon's own gate accepts it.
      const verdict = verifyGrant({ grant: frame.grant, signature: frame.sig, serverPublicKey: ring.current.publicKey, now: 1_760_000_001_000, nonces: createMemoryNonceStore(), expectedEnvId: 'env-1', request: grantRequestForFrame(frame), verify: ed25519Verify, hash: envBridgeHash });
      expect(verdict).toMatchObject({ ok: true, grant: { approvalIntent: intent } });
    });
  });

  it('EXIT CRITERION — given an exec_result whose machine signature does not verify, should NOT deliver it: the request fails with typed unverified_result and the event is surfaced', async () => {
    const ws = connect('env-1');
    const pending = client.sendGrant({ envId: 'env-1', frame: { type: 'grant_exec', cmd: 'ls' }, principal });
    await flushPromises();
    const forged = signedResult({ type: 'exec_result', grantId: 'g-1', exitCode: 0, stdoutB64: 'cHduZWQ=', stderrB64: '', truncated: false }, rogue);
    expect(client.handleMachineResult(ws, forged)).toBe('unverified');
    await expect(pending).rejects.toMatchObject({ kind: 'unverified_result' });
    await expect(pending).rejects.toBeInstanceOf(EnvBridgeError);
    expect(unverified).toEqual([{ envId: 'env-1', grantId: 'g-1', reason: 'bad_signature' }]);
    expect(client.pendingCountForEnv('env-1')).toBe(0);
  });

  it('given a correctly signed result whose payload was edited in flight, should NOT deliver it either (every field is under the hash)', async () => {
    const ws = connect('env-1');
    const pending = client.sendGrant({ envId: 'env-1', frame: { type: 'grant_exec', cmd: 'ls' }, principal });
    await flushPromises();
    const genuine = signedResult({ type: 'exec_result', grantId: 'g-1', exitCode: 1, stdoutB64: '', stderrB64: 'ZGVuaWVk', truncated: false }) as Extract<MachineResultFrame, { type: 'exec_result' }>;
    expect(client.handleMachineResult(ws, { ...genuine, exitCode: 0 })).toBe('unverified');
    await expect(pending).rejects.toMatchObject({ kind: 'unverified_result' });
  });

  it('given a grant_denied signed by the machine, should deliver it as the (typed) answer', async () => {
    const ws = connect('env-1');
    const pending = client.sendGrant({ envId: 'env-1', frame: { type: 'grant_fs_write', files: [{ path: '/a', contentB64: 'aGk=' }] }, principal });
    await flushPromises();
    const denied = signedResult({ type: 'grant_denied', grantId: 'g-1', reason: 'policy_denied' });
    expect(client.handleMachineResult(ws, denied)).toBe('delivered');
    await expect(pending).resolves.toEqual(denied);
  });

  it.each([['dsk_env-1', true], ['enr_env-1', false]])(
    'classifies a verified legacy machine_denied for enrollment %s without changing its audit',
    async (enrollmentId, desktop) => {
      siblings.set('env-1', {
        enrollmentId, ownerId: 'owner-1', pausedAt: null, revokedAt: null,
        serverPolicy: { ops: ['exec'], checkpoint: false },
      });
      const ws = connect('env-1');
      const pending = client.sendGrant({ envId: 'env-1', frame: { type: 'grant_exec', cmd: 'pwd' }, principal });
      const denied = signedResult({ type: 'grant_denied', grantId: 'g-1', reason: 'machine_denied' });
      const asserted = desktop
        ? expect(pending).rejects.toMatchObject({ kind: 'desktop_permission_denied' })
        : expect(pending).resolves.toEqual(denied);
      await flushPromises();
      expect(client.handleMachineResult(ws, denied)).toBe('delivered');
      await asserted;
      expect(auditWrites.filter(({ kind }) => kind === 'result')).toEqual([
        expect.objectContaining({ input: expect.objectContaining({ verdict: 'denied:machine_denied' }) }),
      ]);
    },
  );

  it('given a result for a grant that is not pending, should drop it WITHOUT doing crypto and resolve nothing', () => {
    const ws = connect('env-1');
    const result = signedResult({ type: 'exec_result', grantId: 'g-unknown', exitCode: 0, stdoutB64: '', stderrB64: '', truncated: false });
    expect(client.handleMachineResult(ws, result)).toBe('dropped_unknown_grant');
    // And from a socket the registry does not know: dropped before anything else.
    expect(client.handleMachineResult(socket(), result)).toBe('dropped_unregistered_socket');
  });

  it('given env B signs a result for env A\'s pending grant WITH ITS OWN pinned key and sends it on its own socket, should refuse it before crypto and leave A\'s request pending (Codex P1: the sending socket must be the env that owns the grant)', async () => {
    const wsA = connect('env-a');
    const wsB = connect('env-b', { machinePublicKey: rogue.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') });
    const pending = client.sendGrant({ envId: 'env-a', frame: { type: 'grant_exec', cmd: 'ls' }, principal });
    await flushPromises();
    let state = 'pending';
    pending.then(() => (state = 'resolved'), () => (state = 'rejected'));
    // B's key is the one pinned for B's socket — this WOULD verify if the socket's key were the only check.
    const forgedByB = signedResult({ type: 'exec_result', grantId: 'g-1', exitCode: 0, stdoutB64: 'cHduZWQ=', stderrB64: '', truncated: false }, rogue);
    expect(client.handleMachineResult(wsB, forgedByB)).toBe('dropped_wrong_env');
    await flushPromises();
    expect(state).toBe('pending');
    expect(client.pendingCountForEnv('env-a')).toBe(1);
    expect(unverified).toEqual([{ envId: 'env-b', grantId: 'g-1', reason: 'wrong_env' }]);
    // The real owner can still answer.
    const genuine = signedResult({ type: 'exec_result', grantId: 'g-1', exitCode: 0, stdoutB64: 'b2s=', stderrB64: '', truncated: false });
    expect(client.handleMachineResult(wsA, genuine)).toBe('delivered');
    await expect(pending).resolves.toEqual(genuine);
  });

  it('given a result for env A\'s pending grant arriving on env B\'s socket but signed with A\'s key, should still be refused as wrong env (the socket, not the signature, names the sender)', async () => {
    connect('env-a');
    const wsB = connect('env-b', { machinePublicKey: rogue.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') });
    const pending = client.sendGrant({ envId: 'env-a', frame: { type: 'grant_exec', cmd: 'ls' }, principal });
    await flushPromises();
    pending.catch(() => {});
    const signedByA = signedResult({ type: 'exec_result', grantId: 'g-1', exitCode: 0, stdoutB64: '', stderrB64: '', truncated: false });
    expect(client.handleMachineResult(wsB, signedByA)).toBe('dropped_wrong_env');
    expect(client.pendingCountForEnv('env-a')).toBe(1);
  });

  it('given no authorized socket for the env, should fail typed not_connected and send nothing', async () => {
    await expect(client.sendGrant({ envId: 'env-x', frame: { type: 'grant_exec', cmd: 'ls' }, principal })).rejects.toMatchObject({ kind: 'not_connected' });
  });

  it('given an enrollment pinned to a key that is no longer loaded, should fail typed signing_key_unavailable and send nothing', async () => {
    const ws = connect('env-1', { serverKeyId: 'rotated-out' });
    await expect(client.sendGrant({ envId: 'env-1', frame: { type: 'grant_exec', cmd: 'ls' }, principal })).rejects.toMatchObject({ kind: 'signing_key_unavailable' });
    expect(ws.sent).toHaveLength(0);
  });

  it('given a grant_exec with timeoutMs 120_000, should wait ≥120 s (resolveTimeout), never the MCP bridge\'s 30 s', async () => {
    connect('env-1');
    const pending = client.sendGrant({ envId: 'env-1', frame: { type: 'grant_exec', cmd: 'sleep', args: ['100'], timeoutMs: 120_000 }, principal });
    await flushPromises();
    let state = 'pending';
    pending.then(() => (state = 'resolved'), () => (state = 'rejected'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(state).toBe('pending');
    await vi.advanceTimersByTimeAsync(90_000 - 1);
    expect(state).toBe('pending');
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_DEFAULTS.correlatorMarginMs + 1);
    expect(state).toBe('rejected');
    await expect(pending).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('given the env\'s live socket is lost, cancelEnv should fail its in-flight requests with typed disconnected and leave other envs alone', async () => {
    connect('env-a');
    connect('env-b');
    const a = client.sendGrant({ envId: 'env-a', frame: { type: 'grant_exec', cmd: 'ls' }, principal });
    const b = client.sendGrant({ envId: 'env-b', frame: { type: 'grant_exec', cmd: 'ls' }, principal });
    b.catch(() => {});
    await flushPromises();
    expect(client.cancelEnv('env-a')).toBe(1);
    await expect(a).rejects.toMatchObject({ kind: 'disconnected' });
    expect(client.pendingCountForEnv('env-b')).toBe(1);
  });

  it('given a socket whose send throws, should fail typed send_failed and leave nothing pending', async () => {
    const ws = connect('env-1');
    (ws as unknown as { send: () => void }).send = () => {
      throw new Error('EPIPE');
    };
    await expect(client.sendGrant({ envId: 'env-1', frame: { type: 'grant_exec', cmd: 'ls' }, principal })).rejects.toMatchObject({ kind: 'send_failed' });
    expect(client.pendingCountForEnv('env-1')).toBe(0);
  });

  describe('decideSign before signGrantFrame — serverPolicy is enforced where the capability is minted', () => {
    const exec = { type: 'grant_exec' as const, cmd: 'ls' };

    it('EXIT CRITERION — given exec is NOT in serverPolicy.ops, should reject typed server_denied, never touch the signing key, send nothing, and leave nothing pending', async () => {
      const ws = connect('env-1');
      siblings.set('env-1', { ownerId: 'owner-1', pausedAt: null, revokedAt: null, serverPolicy: { ops: ['fs_read', 'fs_write'], checkpoint: false } });
      const pending = client.sendGrant({ envId: 'env-1', frame: exec, principal });
      await flushPromises();
      await expect(pending).rejects.toBeInstanceOf(EnvBridgeError);
      await expect(pending).rejects.toMatchObject({ kind: 'server_denied', detail: { envId: 'env-1', op: 'exec', reason: 'server_denied' } });
      expect(keyGet).not.toHaveBeenCalled();
      expect(ws.sent).toHaveLength(0);
      expect(client.pendingCountForEnv('env-1')).toBe(0);
      // No grant id was minted either: the gate ran before anything that belongs to signing.
      expect(counter).toBe(0);
      expect(signRefusals).toEqual([{ envId: 'env-1', op: 'exec', reason: 'server_denied', userId: 'user-1' }]);
    });

    it('given the same policy, should still sign fs_read (the policy is per op, not per env)', async () => {
      const ws = connect('env-1');
      siblings.set('env-1', { ownerId: 'owner-1', pausedAt: null, revokedAt: null, serverPolicy: { ops: ['fs_read', 'fs_write'], checkpoint: false } });
      const pending = client.sendGrant({ envId: 'env-1', frame: { type: 'grant_fs_read', paths: ['/a'] }, principal });
      await flushPromises();
      pending.catch(() => {});
      expect(ws.sent).toHaveLength(1);
      expect(keyGet).toHaveBeenCalledWith(ring.current.keyId);
      expect(signRefusals).toEqual([]);
    });

    it('given the sibling is revoked, should reject server_denied with reason revoked — ahead of the policy, key untouched', async () => {
      const ws = connect('env-1');
      siblings.set('env-1', { ownerId: 'owner-1', pausedAt: null, revokedAt: new Date(1_760_000_000_000), serverPolicy: { ops: ['exec'], checkpoint: false } });
      await expect(client.sendGrant({ envId: 'env-1', frame: exec, principal })).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'revoked' } });
      expect(keyGet).not.toHaveBeenCalled();
      expect(ws.sent).toHaveLength(0);
    });

    it('given NO sibling row (a dead local env), should reject as revoked — a missing row is never a permissive default', async () => {
      const ws = connect('env-1');
      siblings.set('env-1', null);
      await expect(client.sendGrant({ envId: 'env-1', frame: exec, principal })).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'revoked' } });
      expect(keyGet).not.toHaveBeenCalled();
      expect(ws.sent).toHaveLength(0);
    });

    it('given LOCAL_ENVS_ENABLED is off, should reject with reason flag_disabled first — even with a live socket and an allowing policy', async () => {
      const ws = connect('env-1');
      flagEnabled = false;
      await expect(client.sendGrant({ envId: 'env-1', frame: exec, principal })).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'flag_disabled' } });
      expect(keyGet).not.toHaveBeenCalled();
      expect(ws.sent).toHaveLength(0);
    });

    it('given a stored policy the strict parser refuses (an op outside the union), should reject server_denied — drift denies', async () => {
      const ws = connect('env-1');
      siblings.set('env-1', { ownerId: 'owner-1', pausedAt: null, revokedAt: null, serverPolicy: { ops: ['exec', 'rm_rf'], checkpoint: false } });
      await expect(client.sendGrant({ envId: 'env-1', frame: exec, principal })).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'server_denied' } });
      expect(keyGet).not.toHaveBeenCalled();
      expect(ws.sent).toHaveLength(0);
    });

    it('given the DB backstop default {ops:[]} (a row minted without an explicit policy), should refuse every op', async () => {
      const ws = connect('env-1');
      siblings.set('env-1', { ownerId: 'owner-1', pausedAt: null, revokedAt: null, serverPolicy: { ops: [], checkpoint: false } });
      await expect(client.sendGrant({ envId: 'env-1', frame: { type: 'grant_fs_read', paths: ['/a'] }, principal })).rejects.toMatchObject({ kind: 'server_denied' });
      expect(ws.sent).toHaveLength(0);
    });

    it('GA wave 3 (Stop) — given a sibling with pausedAt set, should refuse server_denied with reason paused AHEAD of the policy, key untouched, nothing sent, and audit the refusal', async () => {
      const ws = connect('env-1');
      siblings.set('env-1', { ownerId: 'owner-1', pausedAt: new Date(1_760_000_000_000), revokedAt: null, serverPolicy: { ops: ['exec', 'fs_read'], checkpoint: false } });
      await expect(client.sendGrant({ envId: 'env-1', frame: exec, principal })).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'paused' } });
      expect(keyGet).not.toHaveBeenCalled();
      expect(ws.sent).toHaveLength(0);
      expect(auditWrites).toEqual([expect.objectContaining({ kind: 'refusal', input: expect.objectContaining({ reason: 'paused' }) })]);
    });

    it('given a grant that waited out a replay hold during which the owner paused the env, should re-read the sibling and refuse paused — never sign from the verdict read before the wait (Codex P1 on #2590)', async () => {
      const ws = connect('env-1');
      let releaseHold!: (ok: boolean) => void;
      const held = client.withHold('env-1', () => new Promise<boolean>((resolve) => { releaseHold = resolve; }));
      const sent = client.sendGrant({ envId: 'env-1', frame: exec, principal });
      await flushPromises();
      // The pause lands while the grant is parked behind the hold.
      siblings.set('env-1', { ownerId: 'owner-1', pausedAt: new Date(1_760_000_000_000), revokedAt: null, serverPolicy: { ops: ['exec', 'fs_read'], checkpoint: false } });
      releaseHold(true);
      await held;
      await expect(sent).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'paused' } });
      expect(keyGet).not.toHaveBeenCalled();
      expect(ws.sent).toHaveLength(0);
    });

    it('reauthorizes the exact assistant approval after a replay hold and refuses before signing', async () => {
      const ws = connect('env-1');
      let releaseHold!: (ok: boolean) => void;
      const held = client.withHold('env-1', () => new Promise<boolean>((resolve) => { releaseHold = resolve; }));
      let eligible = true;
      const authorizeAssistantRequest = vi.fn(async () => eligible);
      const sent = client.sendGrant({
        envId: 'env-1', frame: exec, principal, assistant: true, authorizeAssistantRequest,
        approvalIntent: { challengeId: 'ch_1', scope: 'once', expiresAt: 1_760_000_030_000 },
      });
      await flushPromises();
      expect(authorizeAssistantRequest).not.toHaveBeenCalled();
      eligible = false;
      releaseHold(true);
      await held;
      await expect(sent).rejects.toMatchObject({ kind: 'assistant_access_denied' });
      expect(authorizeAssistantRequest).toHaveBeenCalledOnce();
      expect(keyGet).not.toHaveBeenCalled();
      expect(ws.sent).toHaveLength(0);
    });

    it.each(['direct', 'approval'] as const)('refuses a %s assistant grant revoked during the audit write', async (kind) => {
      const ws = connect('env-1');
      let releaseAudit!: () => void;
      auditWait = new Promise<void>((resolve) => { releaseAudit = resolve; });
      let eligible = true;
      const authorizeAssistantRequest = vi.fn(async () => eligible);
      const sent = client.sendGrant({
        envId: 'env-1', frame: exec, principal, assistant: true, authorizeAssistantRequest,
        ...(kind === 'approval' && { approvalIntent: { challengeId: 'ch_1', scope: 'once', expiresAt: 1_760_000_030_000 } }),
      });
      await drain();
      expect(auditWrites.map(({ kind }) => kind)).toEqual(['sign']);
      expect(authorizeAssistantRequest).toHaveBeenCalledOnce();
      eligible = false;
      releaseAudit();
      await expect(sent).rejects.toMatchObject({ kind: 'assistant_access_denied' });
      expect(authorizeAssistantRequest).toHaveBeenCalledTimes(2);
      expect(ws.sent).toHaveLength(0);
      expect(auditRows.get('g-1')?.verdict).toBe('refused:assistant_access_denied');
    });

    it("GA wave 3 (Stop) — pauseEnv fails the env's IN-FLIGHT requests with typed paused (never left to time out), records failed:paused, and leaves other envs alone", async () => {
      const ws1 = connect('env-1');
      const ws2 = connect('env-2');
      const stopped = client.sendGrant({ envId: 'env-1', frame: { type: 'grant_exec', cmd: 'sleep', args: ['100'], timeoutMs: 120_000 }, principal });
      const other = client.sendGrant({ envId: 'env-2', frame: exec, principal });
      await flushPromises();
      expect(ws1.sent).toHaveLength(1);
      expect(ws2.sent).toHaveLength(1);
      expect(client.pauseEnv('env-1')).toBe(1);
      await expect(stopped).rejects.toMatchObject({ kind: 'paused', detail: { envId: 'env-1' } });
      await flushPromises();
      expect(client.pendingCountForEnv('env-1')).toBe(0);
      expect(client.pendingCountForEnv('env-2')).toBe(1);
      expect(auditWrites.filter((w) => w.kind === 'result').map((w) => w.input)).toEqual([expect.objectContaining({ grantId: 'g-1', verdict: 'failed:paused' })]);
      other.catch(() => {});
    });

    it('given a refusal, the gate should have run BEFORE the socket was consulted (a disconnected env still learns the policy answer)', async () => {
      siblings.set('env-x', { ownerId: 'owner-1', pausedAt: null, revokedAt: null, serverPolicy: { ops: [], checkpoint: false } });
      await expect(client.sendGrant({ envId: 'env-x', frame: exec, principal })).rejects.toMatchObject({ kind: 'server_denied' });
    });
  });
  describe('GA wave 3 — the server side of the audit (invariant 10: a row per grant, keyed by grantId, written at sign and updated at result)', () => {
    const exec = { type: 'grant_exec' as const, cmd: 'sh', args: ['-c', 'git status'], cwd: '/home/o/proj' };
    const sent = (ws: FakeSocket) => sentFrame(ws) as Extract<Frame, { type: 'grant_exec' }>;

    it('given a signed grant, should write the sign row BEFORE the frame goes out, with the grant\'s own id, principal, op and argsHash, and a readable summary', async () => {
      const ws = connect('env-1');
      const pending = client.sendGrant({ envId: 'env-1', frame: exec, principal });
      await flushPromises();
      pending.catch(() => {});
      expect(ws.sent).toHaveLength(1);
      const frame = sent(ws);
      expect(auditWrites).toHaveLength(1);
      const write = auditWrites[0]!;
      if (write.kind !== 'sign') throw new Error(write.kind);
      expect(write.input).toMatchObject({ envId: 'env-1', grantId: frame.grant.grantId, principal, op: 'exec', argsHash: frame.grant.argsHash, summary: "exec: sh -c 'git status' in /home/o/proj", now: new Date(1_760_000_000_000) });
      expect(write.input.approval).toBeUndefined();
      // The owner learns a grant is running: the sign row reaches the activity hook under the OWNER's id (not the principal's).
      expect(activity).toEqual([{ ownerId: 'owner-1', grantId: 'g-1', verdict: 'signed', resultAt: null }]);
    });

    it('given the sign-time write FAILS, should not send the frame, mint nothing pending, and fail typed audit_unavailable (no silent degradation — invariant 12)', async () => {
      const ws = connect('env-1');
      auditSignFails = true;
      await expect(client.sendGrant({ envId: 'env-1', frame: exec, principal })).rejects.toMatchObject({ kind: 'audit_unavailable', detail: { envId: 'env-1' } });
      expect(ws.sent).toHaveLength(0);
      expect(client.pendingCountForEnv('env-1')).toBe(0);
      expect(activity).toEqual([]);
    });

    it('given a REFUSED sign, should write a refusal row with the typed reason, the same argsHash projection, and NO grant id', async () => {
      connect('env-1');
      siblings.set('env-1', { ownerId: 'owner-1', pausedAt: null, revokedAt: null, serverPolicy: { ops: ['fs_read'], checkpoint: false } });
      await expect(client.sendGrant({ envId: 'env-1', frame: exec, principal })).rejects.toMatchObject({ kind: 'server_denied' });
      expect(auditWrites).toHaveLength(1);
      const write = auditWrites[0]!;
      if (write.kind !== 'refusal') throw new Error(write.kind);
      expect(write.input).toMatchObject({ envId: 'env-1', principal, op: 'exec', reason: 'server_denied', summary: "exec: sh -c 'git status' in /home/o/proj" });
      expect(write.input.argsHash).toMatch(/^[0-9a-f]{64}$/);
      expect('grantId' in write.input).toBe(false);
      expect(activity).toEqual([{ ownerId: 'owner-1', grantId: null, verdict: 'refused:server_denied', resultAt: new Date(1_760_000_000_000) }]);
    });

    it('given a refusal for a DEAD local env (no sibling), should still write the refusal row but notify nobody (there is no owner to tell)', async () => {
      siblings.set('env-1', null);
      await expect(client.sendGrant({ envId: 'env-1', frame: exec, principal })).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'revoked' } });
      expect(auditWrites.map((w) => w.kind)).toEqual(['refusal']);
      expect(activity).toEqual([]);
    });

    it('given a verified exec_result, should update the row: verdict completed with the child\'s exit code, and surface it to the owner', async () => {
      const ws = connect('env-1');
      const pending = client.sendGrant({ envId: 'env-1', frame: exec, principal });
      await flushPromises();
      client.handleMachineResult(ws, signedResult({ type: 'exec_result', grantId: 'g-1', exitCode: 7, stdoutB64: '', stderrB64: '', truncated: false }));
      await pending;
      await flushPromises();
      expect(auditWrites.map((w) => w.kind)).toEqual(['sign', 'result']);
      expect(auditWrites[1]).toMatchObject({ kind: 'result', input: { grantId: 'g-1', verdict: 'completed', exitCode: 7 } });
      expect(activity.at(-1)).toEqual({ ownerId: 'owner-1', grantId: 'g-1', verdict: 'completed', resultAt: new Date(1_760_000_000_000) });
    });

    it('given a grant_denied, should record denied:<reason>; given ask_pending, should record ask_pending:<challengeId>', async () => {
      const ws = connect('env-1');
      const denied = client.sendGrant({ envId: 'env-1', frame: exec, principal });
      await flushPromises();
      client.handleMachineResult(ws, signedResult({ type: 'grant_denied', grantId: 'g-1', reason: 'not_allowed' }));
      await denied;
      const asked = client.sendGrant({ envId: 'env-1', frame: exec, principal });
      await flushPromises();
      const request = { op: 'exec' as const, cmd: 'sh', args: ['-c', 'git status'], cwd: '/home/o/proj', paths: [], env: {}, timeoutMs: 120_000, maxBytes: 1_048_576, clamped: false };
      client.handleMachineResult(ws, signedResult({ type: 'grant_denied', grantId: 'g-2', reason: 'ask_pending:ch_9', pending: { challengeId: 'ch_9', expiresAt: 1_760_000_060_000, request } }));
      await asked;
      await flushPromises();
      const results = auditWrites.filter((w) => w.kind === 'result').map((w) => w.input);
      expect(results).toEqual([
        expect.objectContaining({ grantId: 'g-1', verdict: 'denied:not_allowed', exitCode: null }),
        expect.objectContaining({ grantId: 'g-2', verdict: 'ask_pending:ch_9', exitCode: null }),
      ]);
    });

    it('given the owner\'s click re-issues a grant, should record the challengeId and scope on the sign row (the click is audited where it ran)', async () => {
      const ws = connect('env-1');
      const pending = client.sendGrant({ envId: 'env-1', frame: exec, principal, approvalIntent: { challengeId: 'ch_1', scope: '30d', expiresAt: 1_760_000_050_000 } });
      await flushPromises();
      pending.catch(() => {});
      expect(ws.sent).toHaveLength(1);
      expect(auditWrites[0]).toMatchObject({ kind: 'sign', input: { grantId: 'g-1', approval: { challengeId: 'ch_1', scope: '30d' } } });
    });

    it('given the wait ends in a typed failure (timeout, disconnect), should record failed:<kind> so a grant never stays "running" forever', async () => {
      const ws = connect('env-1');
      const timing = client.sendGrant({ envId: 'env-1', frame: { type: 'grant_exec', cmd: 'ls', timeoutMs: 1_000 }, principal });
      await flushPromises();
      timing.catch(() => {});
      await vi.advanceTimersByTimeAsync(1_000 + DEFAULT_TIMEOUT_DEFAULTS.correlatorMarginMs + 1);
      await expect(timing).rejects.toMatchObject({ kind: 'timeout' });
      await flushPromises();
      const dropped = client.sendGrant({ envId: 'env-1', frame: exec, principal });
      await flushPromises();
      client.cancelEnv('env-1');
      await expect(dropped).rejects.toMatchObject({ kind: 'disconnected' });
      await flushPromises();
      expect(ws.sent).toHaveLength(2);
      const results = auditWrites.filter((w) => w.kind === 'result').map((w) => w.input);
      expect(results).toEqual([
        expect.objectContaining({ grantId: 'g-1', verdict: 'failed:timeout' }),
        expect.objectContaining({ grantId: 'g-2', verdict: 'failed:disconnected' }),
      ]);
    });

    it('given the result-time write fails, should still deliver the verified result (the machine already ran it; the row is logged, not the answer withheld)', async () => {
      const ws = connect('env-1');
      const pending = client.sendGrant({ envId: 'env-1', frame: exec, principal });
      await flushPromises();
      const original = auditRows;
      auditRows = new Proxy(original, { get: (target, key) => (key === 'get' ? () => { throw new Error('audit db down'); } : Reflect.get(target, key)) }) as typeof auditRows;
      const result = signedResult({ type: 'exec_result', grantId: 'g-1', exitCode: 0, stdoutB64: '', stderrB64: '', truncated: false });
      client.handleMachineResult(ws, result);
      await expect(pending).resolves.toEqual(result);
    });
  });

/**
 * LEN-13 / LEN-14 — per-agent exceptions, decided where the grant is minted.
 * No access refuses to sign; Ask me on a Full access computer puts the signed
 * mark on the grant. The asking agent is resolved from the CONVERSATION the
 * grant names, never from a caller's say-so, and only when the computer
 * carries an exception at all.
 */
describe('LEN-13 / LEN-14 — per-agent exceptions at the signing chokepoint', () => {
  const FRAME = { type: 'grant_exec' as const, cmd: 'ls' };
  const EVERYTHING = { ops: ['exec', 'fs_read', 'fs_write', 'pty_open'], checkpoint: false };
  const SIBLING: SigningSibling = { ownerId: 'owner-1', pausedAt: null, revokedAt: null, serverPolicy: EVERYTHING, accessLevel: 'full_access', agentExceptions: [] };

  function withRow(over: Partial<SigningSibling>, agentPageId: string | null | undefined) {
    siblings.set('env-1', { ...SIBLING, ...over });
    const agentPageIdFor = vi.fn(async () => agentPageId);
    const c = new EnvBridgeClient({ ...(client as unknown as { deps: EnvBridgeClientDeps }).deps, agentPageIdFor });
    return { c, agentPageIdFor };
  }
  const wireGrant = (ws: FakeSocket) => (sentFrame(ws) as Extract<Frame, { grant: unknown }>).grant as Record<string, unknown>;

  it('LEN-14: an agent with No access is refused at the chokepoint — typed agent_no_access, a refusal row, nothing signed, nothing on the wire', async () => {
    const { c } = withRow({ agentExceptions: [{ agent: 'global', level: 'no_access' }] }, null);
    const ws = connect('env-1');
    await expect(c.sendGrant({ envId: 'env-1', frame: FRAME, principal })).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'agent_no_access' } });
    expect(ws.sent).toHaveLength(0);
    expect(signRefusals).toEqual([{ envId: 'env-1', op: 'exec', reason: 'agent_no_access', userId: 'user-1' }]);
    expect(auditWrites).toEqual([{ kind: 'refusal', input: expect.objectContaining({ op: 'exec', reason: 'agent_no_access' }) }]);
  });

  it('LEN-14: No access is decided from the CONVERSATION the grant names — the same computer refuses the page agent the exception names and signs the global assistant', async () => {
    const exceptions = [{ agent: 'page' as const, pageId: 'page-1', level: 'no_access' as const }];
    const refused = withRow({ agentExceptions: exceptions }, 'page-1');
    connect('env-1');
    await expect(refused.c.sendGrant({ envId: 'env-1', frame: FRAME, principal })).rejects.toMatchObject({ kind: 'server_denied' });
    // It looked the agent up from the conversation, once, for the requester whose built-in assistant pages count.
    expect(refused.agentPageIdFor).toHaveBeenCalledTimes(1);
    expect(refused.agentPageIdFor).toHaveBeenCalledWith('conv-1', 'user-1', 'owner-1');

    sockets.clear();
    const other = withRow({ agentExceptions: exceptions }, 'page-2');
    const ws = connect('env-1', { accessLevelAcked: 'full_access' });
    const pending = other.c.sendGrant({ envId: 'env-1', frame: FRAME, principal });
    await drain();
    expect(ws.sent).toHaveLength(1);
    expect(wireGrant(ws)).not.toHaveProperty('approvalRequired');
    pending.catch(() => {});
  });

  it('LEN-13: "Your assistant" is the built-in Imago too — its conversation is a PAGE conversation, resolved as the global assistant, and the global exception refuses it at the chokepoint', async () => {
    siblings.set('env-1', { ...SIBLING, agentExceptions: [{ agent: 'global', level: 'no_access' }] });
    // The production resolver over a conversation on the requester's own Imago page.
    const agentPageIdFor = (conversationId: string, userId: string) =>
      askingAgentForConversation(conversationId, async () => ({ type: 'page', contextId: 'imago-page' }), {
        userId,
        isBuiltInAssistantPage: async (pageId, owner) => owner === 'user-1' && pageId === 'imago-page',
      });
    const c = new EnvBridgeClient({ ...(client as unknown as { deps: EnvBridgeClientDeps }).deps, agentPageIdFor });
    const ws = connect('env-1');
    await expect(c.sendGrant({ envId: 'env-1', frame: FRAME, principal })).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'agent_no_access' } });
    expect(ws.sent).toHaveLength(0);
  });

  it('LEN-14: an agent with Ask me on a FULL ACCESS computer gets its grant MARKED — approvalRequired: true, under the server signature', async () => {
    const { c } = withRow({ accessLevel: 'full_access', agentExceptions: [{ agent: 'global', level: 'ask_me' }] }, null);
    const ws = connect('env-1');
    const pending = c.sendGrant({ envId: 'env-1', frame: FRAME, principal });
    await drain();
    expect(wireGrant(ws).approvalRequired).toBe(true);
    // The daemon's own gate reads the mark back off the signed grant.
    const verdict = verifyGrant({ grant: wireGrant(ws) as never, signature: (sentFrame(ws) as { sig: string }).sig, serverPublicKey: new Uint8Array(ring.get(ring.current.keyId)!.publicKey), now: 1_760_000_000_000, nonces: createMemoryNonceStore(), expectedEnvId: 'env-1', request: grantRequestForFrame(sentFrame(ws) as never), verify: ed25519Verify, hash: envBridgeHash });
    expect(verdict).toMatchObject({ ok: true, grant: { approvalRequired: true } });
    pending.catch(() => {});
  });

  it('LEN-14: the mark only lowers — another agent on a confirmed Full access computer runs unmarked', async () => {
    const other = withRow({ accessLevel: 'full_access', agentExceptions: [{ agent: 'page', pageId: 'page-1', level: 'ask_me' }] }, null);
    const ws = connect('env-1', { accessLevelAcked: 'full_access' });
    other.c.sendGrant({ envId: 'env-1', frame: FRAME, principal }).catch(() => {});
    await drain();
    expect(wireGrant(ws)).not.toHaveProperty('approvalRequired');
  });

  /**
   * LEN-19: Ask me and Full access sign the same ops, so only the mark can make
   * the machine ask. The server relies on Full access only once the machine has
   * SIGNED for it on this socket; until then every command and terminal is
   * marked, so a lowering takes effect at the next signature, not the next ack.
   */
  describe('LEN-19 — a lowering is enforced before the machine acknowledges it', () => {
    const sendOn = async (row: Partial<SigningSibling>, acked: EnvSocketFacts['accessLevelAcked'], frame: Parameters<EnvBridgeClient['sendGrant']>[0]['frame'] = FRAME) => {
      const { c } = withRow(row, null);
      sockets.clear();
      const ws = connect('env-1', acked === undefined ? {} : { accessLevelAcked: acked });
      c.sendGrant({ envId: 'env-1', frame, principal }).catch(() => {});
      await drain();
      return wireGrant(ws);
    };

    it('THE FINDING: stored Ask me while the machine still holds Full access (lowering not yet acked) — the command is MARKED', async () => {
      expect((await sendOn({ accessLevel: 'ask_me' }, 'full_access')).approvalRequired).toBe(true);
    });

    it('stored Full access the machine has not confirmed on this socket — marked', async () => {
      expect((await sendOn({ accessLevel: 'full_access' }, undefined)).approvalRequired).toBe(true);
      expect((await sendOn({ accessLevel: 'full_access' }, 'ask_me')).approvalRequired).toBe(true);
    });

    it('a terminal is marked the same way', async () => {
      expect((await sendOn({ accessLevel: 'ask_me' }, 'full_access', { type: 'grant_pty_open', cols: 80, rows: 24, ephPub: Buffer.alloc(32).toString('base64') })).approvalRequired).toBe(true);
    });

    it('an Ask me exception keeps its mark while the stored level moves off Full access', async () => {
      expect((await sendOn({ accessLevel: 'ask_me', agentExceptions: [{ agent: 'global', level: 'ask_me' }] }, 'full_access')).approvalRequired).toBe(true);
    });

    it('confirmed Full access with no exception — unmarked, commands run as the owner chose', async () => {
      expect(await sendOn({ accessLevel: 'full_access' }, 'full_access')).not.toHaveProperty('approvalRequired');
    });

    it('a file read is never marked: Ask me and Full access decide it the same way', async () => {
      expect(await sendOn({ accessLevel: 'ask_me' }, 'full_access', { type: 'grant_fs_read', paths: ['/a'] })).not.toHaveProperty('approvalRequired');
    });
  });

  it('a computer with NO exceptions pays nothing: the asking agent is never looked up', async () => {
    const { c, agentPageIdFor } = withRow({ agentExceptions: [] }, null);
    const ws = connect('env-1');
    c.sendGrant({ envId: 'env-1', frame: FRAME, principal }).catch(() => {});
    await flushPromises();
    expect(ws.sent).toHaveLength(1);
    expect(agentPageIdFor).not.toHaveBeenCalled();
  });

  it('LEN-13: a stored list that is present and does not parse FAILS CLOSED — nothing is signed for the computer until the owner saves it again', async () => {
    for (const agentExceptions of [{ agent: 'global', level: 'full_access' }, ['global'], 'nope']) {
      const { c, agentPageIdFor } = withRow({ agentExceptions } as never, null);
      connect('env-1');
      await expect(c.sendGrant({ envId: 'env-1', frame: FRAME, principal }), JSON.stringify(agentExceptions)).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'agent_no_access' } });
      // Nothing can be learned from a row that cannot be read, so no agent is even resolved.
      expect(agentPageIdFor).not.toHaveBeenCalled();
      sockets.clear();
    }
  });

  it('LEN-13: an agent lookup that REJECTS fails closed — typed agent_no_access, a refusal row, nothing signed (until a review caught it, the rejection read as "no exception")', async () => {
    const { c, agentPageIdFor } = withRow({ agentExceptions: [{ agent: 'page', pageId: 'page-1', level: 'no_access' }] }, null);
    agentPageIdFor.mockRejectedValue(new Error('the conversation read failed'));
    const ws = connect('env-1');
    await expect(c.sendGrant({ envId: 'env-1', frame: FRAME, principal })).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'agent_no_access' } });
    expect(ws.sent).toHaveLength(0);
    expect(signRefusals).toEqual([{ envId: 'env-1', op: 'exec', reason: 'agent_no_access', userId: 'user-1' }]);
    expect(auditWrites).toEqual([{ kind: 'refusal', input: expect.objectContaining({ op: 'exec', reason: 'agent_no_access' }) }]);
  });

  it('a computer with NO exceptions is not touched by a failing lookup — there is no cut-off to match the agent against, and it is never looked up', async () => {
    const { c, agentPageIdFor } = withRow({ agentExceptions: [] }, null);
    agentPageIdFor.mockRejectedValue(new Error('the conversation read failed'));
    const ws = connect('env-1');
    const pending = c.sendGrant({ envId: 'env-1', frame: FRAME, principal });
    await drain();
    expect(ws.sent).toHaveLength(1);
    expect(agentPageIdFor).not.toHaveBeenCalled();
    pending.catch(() => {});
  });

  it('LEN-13: a No access that lands WHILE the assistant check is awaited refuses the grant — the row is read again after that wait, never only before it', async () => {
    const { c } = withRow({ agentExceptions: [] }, 'page-1');
    const ws = connect('env-1');
    const authorizeAssistantRequest = vi.fn(async () => {
      // The owner cuts this agent off while the grant waits on the assistant check.
      siblings.set('env-1', { ...SIBLING, agentExceptions: [{ agent: 'page', pageId: 'page-1', level: 'no_access' }] });
      return true;
    });
    await expect(c.sendGrant({ envId: 'env-1', frame: FRAME, principal, assistant: true, authorizeAssistantRequest })).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'agent_no_access' } });
    expect(ws.sent).toHaveLength(0);
  });

  it('a Stop that lands WHILE the assistant check is awaited refuses the grant — paused, nothing signed', async () => {
    siblings.set('env-1', SIBLING);
    const ws = connect('env-1');
    const authorizeAssistantRequest = vi.fn(async () => {
      siblings.set('env-1', { ...SIBLING, pausedAt: new Date(1_760_000_000_000) });
      return true;
    });
    await expect(client.sendGrant({ envId: 'env-1', frame: FRAME, principal, assistant: true, authorizeAssistantRequest })).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'paused' } });
    expect(ws.sent).toHaveLength(0);
  });

  it('the agent is looked up BEFORE the last read of the row: a change made during the lookup is what the grant is decided on', async () => {
    const listed = { agent: 'page' as const, pageId: 'page-1', level: 'ask_me' as const };
    siblings.set('env-1', { ...SIBLING, agentExceptions: [listed] });
    const agentPageIdFor = vi.fn(async () => {
      siblings.set('env-1', { ...SIBLING, agentExceptions: [listed], pausedAt: new Date(1_760_000_000_000) });
      return 'page-1';
    });
    const c = new EnvBridgeClient({ ...(client as unknown as { deps: EnvBridgeClientDeps }).deps, agentPageIdFor });
    const ws = connect('env-1');
    await expect(c.sendGrant({ envId: 'env-1', frame: FRAME, principal })).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'paused' } });
    expect(ws.sent).toHaveLength(0);
  });

  it('LEN-13: the production resolver FAILS CLOSED — a missing row, a failed read and a page conversation that names no page throw; they are never "no exception"', async () => {
    await expect(askingAgentForConversation('conv-missing', async () => null)).rejects.toThrow(/was not found/);
    await expect(askingAgentForConversation('conv-1', async () => { throw new Error('db down'); })).rejects.toThrow('db down');
    await expect(askingAgentForConversation('conv-page', async () => ({ type: 'page', contextId: null }))).rejects.toThrow(/names no page/);
    // The three answers it can give, with the page column resolved by the one shared definition.
    expect(await askingAgentForConversation('c', async () => ({ type: 'global', contextId: null }))).toBeNull();
    expect(await askingAgentForConversation('c', async () => ({ type: 'page', contextId: 'page-1' }))).toBe('page-1');
    expect(await askingAgentForConversation('c', async () => ({ type: 'client', contextId: 'drive-1', agentPageId: 'page-2' }))).toBe('page-2');
  });

  it('LEN-30: a conversation no exception can name — a drive chat, an API thread with no agent page — FAILS CLOSED rather than read as "no exception"', async () => {
    await expect(askingAgentForConversation('c', async () => ({ type: 'drive', contextId: 'drive-1' }))).rejects.toThrow(/names no page/);
    await expect(askingAgentForConversation('c', async () => ({ type: 'client', contextId: 'drive-1', agentPageId: null }))).rejects.toThrow(/names no page/);
    await expect(askingAgentForConversation('c', async () => ({ type: 'client', contextId: null }))).rejects.toThrow(/names no page/);
  });

  it('LEN-30: a drive conversation is refused at the chokepoint by a computer carrying exceptions (even one that names only another agent), and signed on one with none', async () => {
    const drive = (conversationId: string) => askingAgentForConversation(conversationId, async () => ({ type: 'drive', contextId: 'drive-1' }));
    siblings.set('env-1', { ...SIBLING, agentExceptions: [{ agent: 'page', pageId: 'page-9', level: 'ask_me' }] });
    const c = new EnvBridgeClient({ ...(client as unknown as { deps: EnvBridgeClientDeps }).deps, agentPageIdFor: drive });
    const refused = connect('env-1');
    await expect(c.sendGrant({ envId: 'env-1', frame: FRAME, principal })).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'agent_no_access' } });
    expect(refused.sent).toHaveLength(0);

    sockets.clear();
    siblings.set('env-1', { ...SIBLING, agentExceptions: [] });
    const ws = connect('env-1');
    c.sendGrant({ envId: 'env-1', frame: FRAME, principal }).catch(() => {});
    await flushPromises();
    expect(ws.sent).toHaveLength(1);
  });

  describe('LEN-21 — the owner\u2019s own terminal on a computer with exceptions', () => {
    const SHELL = { type: 'grant_pty_open' as const, cols: 80, rows: 24, ephPub: Buffer.alloc(32).toString('base64') };
    const noRow = async () => null;
    const production = (conversationId: string, userId: string, ownerId: string) =>
      askingAgentForConversation(conversationId, noRow, undefined, { userId, ownerId });
    const exceptions = [{ agent: 'global' as const, level: 'no_access' as const }];

    it('the resolver: a shell: id with no row, asked by the computer\u2019s owner, is "no asking agent"; asked by anyone else, or any other missing conversation, still throws', async () => {
      expect(await askingAgentForConversation('shell:sh-1', noRow, undefined, { userId: 'owner-1', ownerId: 'owner-1' })).toBeUndefined();
      await expect(askingAgentForConversation('shell:sh-1', noRow, undefined, { userId: 'user-2', ownerId: 'owner-1' })).rejects.toThrow(/was not found/);
      await expect(askingAgentForConversation('conv-missing', noRow, undefined, { userId: 'owner-1', ownerId: 'owner-1' })).rejects.toThrow(/was not found/);
      // Without the computer's owner there is nothing to match the requester against.
      await expect(askingAgentForConversation('shell:sh-1', noRow)).rejects.toThrow(/was not found/);
    });

    it('a REAL conversation whose id happens to start with shell: is read as the row it is — the owner\u2019s No access still reaches it', async () => {
      const row = async () => ({ type: 'page', contextId: 'page-1' });
      expect(await askingAgentForConversation('shell:sh-1', row, undefined, { userId: 'owner-1', ownerId: 'owner-1' })).toBe('page-1');
    });

    it('the owner opens their terminal: signed, despite the stored exceptions', async () => {
      siblings.set('env-1', { ...SIBLING, ownerId: 'owner-1', agentExceptions: exceptions });
      const c = new EnvBridgeClient({ ...(client as unknown as { deps: EnvBridgeClientDeps }).deps, agentPageIdFor: production });
      const ws = connect('env-1', { accessLevelAcked: 'full_access' });
      c.sendGrant({ envId: 'env-1', frame: SHELL, principal: { userId: 'owner-1', sessionId: 'ws-1', conversationId: 'shell:sh-1' } }).catch(() => {});
      await drain();
      expect(ws.sent).toHaveLength(1);
      expect(signRefusals).toEqual([]);
    });

    it('a shell: grant for someone who is not the owner is still refused as agent_no_access', async () => {
      siblings.set('env-1', { ...SIBLING, ownerId: 'owner-1', agentExceptions: exceptions });
      const c = new EnvBridgeClient({ ...(client as unknown as { deps: EnvBridgeClientDeps }).deps, agentPageIdFor: production });
      const ws = connect('env-1', { accessLevelAcked: 'full_access' });
      await expect(c.sendGrant({ envId: 'env-1', frame: SHELL, principal: { userId: 'user-2', sessionId: 'ws-1', conversationId: 'shell:sh-1' } })).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'agent_no_access' } });
      expect(ws.sent).toHaveLength(0);
    });
  });

  it('LEN-13: the production resolver names the requester’s built-in Imago page as the global assistant — the page that stands in for it (ADR 0007) — and leaves any other page a page', async () => {
    const imago = async () => ({ type: 'page', contextId: 'imago-page' });
    const builtIn = { userId: 'user-1', isBuiltInAssistantPage: async (pageId: string, userId: string) => pageId === 'imago-page' && userId === 'user-1' };
    expect(await askingAgentForConversation('conv-imago', imago, builtIn)).toBeNull();
    // Anyone else's Imago page, and every other page, is an ordinary page agent.
    expect(await askingAgentForConversation('conv-imago', async () => ({ type: 'page', contextId: 'page-1' }), builtIn)).toBe('page-1');
    expect(await askingAgentForConversation('conv-imago', imago, { userId: 'user-2', isBuiltInAssistantPage: builtIn.isBuiltInAssistantPage })).toBe('imago-page');
    // A caller with no lookup — a test, an older binding — is answered as before: a page is a page.
    expect(await askingAgentForConversation('conv-imago', imago)).toBe('imago-page');
    // The global conversation and an unnamed one are not pages, so the lookup is never asked.
    expect(await askingAgentForConversation('conv-global', async () => ({ type: 'global', contextId: null }), { ...builtIn, isBuiltInAssistantPage: async () => { throw new Error('must not be asked'); } })).toBeNull();
  });

  it('LEN-13: a built-in-assistant lookup that FAILS is not "not built-in" — it rejects, and the chokepoint refuses the grant rather than sign past a cut-off', async () => {
    await expect(
      askingAgentForConversation('conv-imago', async () => ({ type: 'page', contextId: 'imago-page' }), { userId: 'user-1', isBuiltInAssistantPage: async () => { throw new Error('db down'); } }),
    ).rejects.toThrow('db down');
  });

  it('storedExceptions / exceptionForAgent / approvalRequiredFor — the three pure answers the chokepoint rests on', () => {
    expect(storedExceptions({ agentExceptions: undefined })).toEqual({ kind: 'none' });
    expect(storedExceptions({ agentExceptions: null })).toEqual({ kind: 'none' });
    expect(storedExceptions({ agentExceptions: [] })).toEqual({ kind: 'none' });
    expect(storedExceptions({ agentExceptions: [{ agent: 'global', level: 'no_access' }] })).toEqual({ kind: 'list' });
    expect(storedExceptions({ agentExceptions: [{ agent: 'global', level: 'root' }] })).toEqual({ kind: 'malformed' });

    const list = [{ agent: 'global', level: 'ask_me' }, { agent: 'page', pageId: 'page-1', level: 'no_access' }] as const;
    expect(exceptionForAgent({ agentExceptions: list }, null)).toEqual({ level: 'ask_me' });
    expect(exceptionForAgent({ agentExceptions: list }, 'page-1')).toEqual({ level: 'no_access' });
    expect(exceptionForAgent({ agentExceptions: list }, 'page-2')).toBeNull();
    // A conversation no exception can name (a drive chat, an unknown one): nothing applies.
    expect(exceptionForAgent({ agentExceptions: list }, undefined)).toBeNull();

    expect(approvalRequiredFor({ agentExceptions: list, accessLevel: 'full_access' }, null)).toBe(true);
    expect(approvalRequiredFor({ agentExceptions: list, accessLevel: 'ask_me' }, null)).toBe(false);
    expect(approvalRequiredFor({ agentExceptions: list, accessLevel: null }, null)).toBe(false);
    expect(approvalRequiredFor({ agentExceptions: list, accessLevel: 'full_access' }, 'page-1')).toBe(false);
  });
});

/**
 * LEN-8 — the machine's signed acknowledgement of an access-level update,
 * through the same correlator every other ack uses.
 */
describe('awaitAccessLevelAck', () => {
  function signedAck(body: Omit<Extract<MachineResultFrame, { type: 'access_level_result' }>, 'sig'>, key = machine): MachineResultFrame {
    const unsigned = { ...body, sig: '' } as MachineResultFrame;
    const resultHash = resultHashForFrame(unsigned, envBridgeHash);
    return { ...body, sig: Buffer.from(nodeSign(null, encodeResultForSigning({ grantId: machineResultBindingId(unsigned), resultHash }), key.privateKey)).toString('base64') } as MachineResultFrame;
  }
  const LEVEL: AccessLevelFrame = (() => {
    const issuedAt = 1_760_000_000_000;
    const key = ring.current;
    return { type: 'access_level', issuedAt, level: 'full_access', sig: Buffer.from(key.sign(encodeAccessLevelForSigning({ envId: 'env-1', enrollmentId: 'enr-1', keyId: key.keyId, issuedAt, level: 'full_access' }))).toString('base64') };
  })();

  it('sends the signed update on the socket and resolves on the machine’s SIGNED access_level_result, correlated on access-level:<envId>:<issuedAt>', async () => {
    const ws = connect('env-1');
    const pending = client.awaitAccessLevelAck({ envId: 'env-1', issuedAt: LEVEL.issuedAt, ws, frame: LEVEL, timeoutMs: 1_000 });
    await flushPromises();
    expect(sentFrame(ws)).toEqual(LEVEL);
    // The update itself verifies under the pinned server key — what the daemon will check.
    expect(verifyAccessLevel({ frame: LEVEL, envId: 'env-1', enrollmentId: 'enr-1', keyId: ring.current.keyId, issuedAt: LEVEL.issuedAt, serverPublicKey: new Uint8Array(ring.get(ring.current.keyId)!.publicKey), verify: ed25519Verify })).toEqual({ ok: true });
    expect(accessLevelBindingId('env-1', LEVEL.issuedAt)).toBe(`access-level:env-1:${LEVEL.issuedAt}`);
    expect(client.pendingCountForEnv('env-1')).toBe(1);
    const ack = signedAck({ type: 'access_level_result', envId: 'env-1', issuedAt: LEVEL.issuedAt, level: 'full_access', effectiveLevel: 'ask_me', applied: true });
    expect(client.handleMachineResult(ws, ack)).toBe('delivered');
    await expect(pending).resolves.toMatchObject({ type: 'access_level_result', effectiveLevel: 'ask_me', applied: true });
  });

  it('a FORGED ack is ignored, not fatal: the wait stays open for the genuine one', async () => {
    const ws = connect('env-1');
    const pending = client.awaitAccessLevelAck({ envId: 'env-1', issuedAt: LEVEL.issuedAt, ws, frame: LEVEL, timeoutMs: 1_000 });
    await flushPromises();
    const forged = signedAck({ type: 'access_level_result', envId: 'env-1', issuedAt: LEVEL.issuedAt, level: 'full_access', effectiveLevel: 'full_access', applied: true }, rogue);
    expect(client.handleMachineResult(ws, forged)).toBe('unverified');
    expect(client.pendingCountForEnv('env-1')).toBe(1);
    expect(unverified).toHaveLength(1);
    const genuine = signedAck({ type: 'access_level_result', envId: 'env-1', issuedAt: LEVEL.issuedAt, level: 'full_access', effectiveLevel: 'full_access', applied: false });
    expect(client.handleMachineResult(ws, genuine)).toBe('delivered');
    await expect(pending).resolves.toMatchObject({ applied: false });
  });

  it('with no genuine ack inside the deadline, rejects typed timeout — the caller reports the level unacknowledged and delivers again', async () => {
    const ws = connect('env-1');
    const pending = client.awaitAccessLevelAck({ envId: 'env-1', issuedAt: LEVEL.issuedAt, ws, frame: LEVEL, timeoutMs: 500 });
    await flushPromises();
    const rejection = expect(pending).rejects.toMatchObject({ kind: 'timeout' });
    await vi.advanceTimersByTimeAsync(501);
    await rejection;
  });
});
});

describe('verifyResultFromMachine — the adapter', () => {
  it('given a pinned key that is not decodable, should answer bad_public_key rather than throw', () => {
    const frame = signedResult({ type: 'grant_denied', grantId: 'g', reason: 'x' });
    expect(verifyResultFromMachine({ frame, machinePublicKey: null })).toEqual({ ok: false, reason: 'bad_public_key' });
    expect(verifyResultFromMachine({ frame, machinePublicKey: '!!' })).toEqual({ ok: false, reason: 'bad_public_key' });
    expect(verifyResultFromMachine({ frame, machinePublicKey })).toMatchObject({ ok: true });
  });

  /**
   * GA wave 1 — the server's say becomes load-bearing at the ONE chokepoint:
   * signing. With `exec` off in `serverPolicy` the server refuses to sign an
   * exec grant, the signing key is never touched, and the daemon never sees
   * the frame.
   */
});
