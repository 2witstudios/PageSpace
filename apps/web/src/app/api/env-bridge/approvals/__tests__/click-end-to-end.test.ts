/**
 * THE OWNER'S CLICK, END TO END — the row this workstream actually rests on.
 *
 * Hardening B was verified in three places that each passed while the feature
 * did not work at all: the route relayed the assertion, the daemon refused a
 * click without one, and the codec carried one — but `signGrantFrame` sat
 * BETWEEN the route and the wire and rebuilt `approvalIntent` from
 * `{challengeId, scope, expiresAt}` only, silently dropping the assertion. So
 * every real approval reached the machine unproven, was refused
 * `approval_unproven`, and the pending question had already been spent, which
 * the owner could not even retry. Three green suites, one dead feature; the
 * gap was exactly the hop none of them crossed (Codex P1 on #2599).
 *
 * What this file crosses, with nothing mocked between these hops (LEN-1, ADR 0010):
 *
 *   the card's POST body
 *     → POST /api/env-bridge/approvals/[challengeId]   (the real route)
 *     → the real `signGrantFrame`, under a real Ed25519 server keyring
 *     → the real canonical bytes, JSON round-tripped as the socket sends them
 *     → `decodeFrame`                                  (the daemon's codec)
 *     → `verifyGrant`                                  (the daemon's grant gate)
 *     → the daemon's click branch, re-stated here hop for hop
 *
 * WHAT THIS DOES NOT CROSS, and where it is covered instead. The bridge client
 * is stubbed at `sendGrant`: its socket, its correlator and its pre-sign
 * decision (the row read, the No access refusal, the last read before the
 * signature) are exercised in `apps/web/src/lib/env-bridge/__tests__/bridge-client.test.ts`.
 * And `daemonHonours` below is a local re-statement of the dispatcher's click
 * branch over the REAL core (`verifyGrant`, `decideExecution`), not the
 * dispatcher itself: `createDispatcher` adds the nonce store, the audit trail,
 * the pause latch and the approvals file, and `packages/cli`'s own suites run
 * the real one — `dispatcher.test.ts`, and `env-connect.test.ts` over a real
 * socket. A change to the dispatcher's branch that this re-statement does not
 * mirror is not caught here; it is caught there. The passkey proof gate
 * (`verifyOwnerApproval`) no longer exists: a click is the server's signature.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@pagespace/lib/audit/audit-log', () => ({ audit: vi.fn(), auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { api: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }, logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }));
vi.mock('@pagespace/lib/services/drive-envs/local-envs-enabled', () => ({ isLocalEnvsEnabled: vi.fn(() => true) }));
vi.mock('@/lib/auth', () => ({ authenticateRequestWithOptions: vi.fn(), isAuthError: vi.fn(() => false) }));
vi.mock('@/lib/drive-envs/drive-envs-runtime', () => ({ getDriveEnvStore: vi.fn(), rememberEnvApproval: vi.fn(async () => null), getApprovalMirrorStore: vi.fn(), markEnvApprovalRevoked: vi.fn(async () => null), markEnvApprovalAcknowledged: vi.fn(async () => null), expireSessionEnvApprovalsForOtherEpoch: vi.fn(async () => 0) }));
vi.mock('@/lib/env-bridge/revoke', () => ({ revokeLocalEnvApproval: vi.fn() }));
vi.mock('@/lib/env-bridge/bridge-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env-bridge/bridge-client')>();
  return { ...actual, getEnvBridgeClient: vi.fn() };
});

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import { GET, POST } from '../[challengeId]/route';
import { authenticateRequestWithOptions } from '@/lib/auth';
import { getDriveEnvStore, rememberEnvApproval } from '@/lib/drive-envs/drive-envs-runtime';
import { getEnvBridgeClient } from '@/lib/env-bridge/bridge-client';
import { getPendingApprovalStore, resetPendingApprovalStoreForTesting, type PendingEnvApproval } from '@/lib/env-bridge/pending-approvals';
import { signGrantFrame } from '@/lib/env-bridge/grant-signer';
import { envBridgeHash, ed25519Verify } from '@/lib/env-bridge/crypto';
import { parseServerSigningKeyring, type SigningKeyPrimitives } from '@pagespace/lib/env-bridge/server-signing-key';
import { createMemoryNonceStore, verifyGrant, canonicalizeArgs, GRANT_OPS, type Grant, type ApprovalIntent } from '@pagespace/lib/env-bridge/grant';
import { decodeFrame, type Frame } from '@pagespace/lib/env-bridge/frame-codec';
import { executionRequestForFrame, grantRequestForFrame, type GrantFrame, type UnsignedGrantFrame } from '@pagespace/lib/env-bridge/grant-args';
import { decideExecution, type DecideExecutionInput, type LocalApproval, type NormalizedRequest } from '@pagespace/lib/env-bridge/decide-execution';
import { pendingRequestForWire } from '@pagespace/lib/env-bridge/pending-request';
import type { MachinePolicy } from '@pagespace/lib/env-bridge/policy-types';

const OWNER = 'user_owner';
const ENV = 'env_1';
const NOW = Date.parse('2026-09-09T12:00:00.000Z');

const FRAME = { type: 'grant_exec' as const, cmd: 'sh', args: ['-c', 'git status'], cwd: '/home/o/proj', env: { CI: '1' } };
const PRINCIPAL = { userId: OWNER, sessionId: 'sess_1', conversationId: 'conv_1' };

// ---- a real server signing keyring ------------------------------------------

const primitives: SigningKeyPrimitives = {
  importPrivateKey: (pkcs8) => {
    const privateKey = createPrivateKey({ key: Buffer.from(pkcs8), type: 'pkcs8', format: 'der' });
    return { publicKey: new Uint8Array(createPublicKey(privateKey).export({ type: 'spki', format: 'der' })), sign: (m) => new Uint8Array(nodeSign(null, m, privateKey)) };
  },
  hash: (bytes) => envBridgeHash(bytes),
};
const ringVerdict = parseServerSigningKeyring({ single: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'), multi: undefined }, primitives);
if (!ringVerdict.ok) throw new Error('keyring');
const KEYRING = ringVerdict.keyring;
const SERVER_KEY_ID = KEYRING.keyIds[0]!;
const SERVER_PUBLIC_KEY = KEYRING.get(SERVER_KEY_ID)!.publicKey;

// ---- the machine side, built from the REAL core ------------------------------

/** The owner's policy on this machine: `ask`, so every command reaches the click. */
const POLICY: MachinePolicy = { mode: 'ask', principals: [OWNER], ops: [], roots: ['/home/o/proj'], envAllowlist: ['CI'], maxBytes: 1_048_576, maxTimeoutMs: 120_000 };
const identityProbe = { realpath: (path: string) => path, isSymlink: () => false };

const decide = (grant: Grant, request: DecideExecutionInput['request'], localApproval?: LocalApproval) =>
  decideExecution({
    grant,
    request,
    machinePolicy: POLICY,
    serverPolicy: { ops: [...GRANT_OPS], checkpoint: false },
    capabilities: { shell: true, pty: false, fs: true, checkpoint: false },
    probe: identityProbe,
    approvals: { entries: [], now: NOW, resolveArgv0: () => null, hashCommand: envBridgeHash },
    ...(localApproval !== undefined && { localApproval }),
  });

/**
 * What the machine froze when it asked: the normalized request of the FIRST
 * `decideExecution` (the real one), under the grant that framed it.
 */
function machineFreezes(frame: UnsignedGrantFrame): { grant: Grant; request: NormalizedRequest; exp: number } {
  const unsigned = { ...frame, grant: {}, sig: '' } as GrantFrame;
  const request = grantRequestForFrame(unsigned);
  const grant: Grant = { grantId: 'g_ask', envId: ENV, principal: PRINCIPAL, op: request.op, argsHash: envBridgeHash(canonicalizeArgs(request.args)), iat: NOW - 1_000, exp: NOW + 30_000, nonce: 'n_ask' };
  // The dispatcher feeds the core the EXECUTION projection of the same frame.
  const asked = decide(grant, executionRequestForFrame(unsigned));
  if (asked.kind !== 'ask') throw new Error(`expected the machine to ask, got ${asked.kind}`);
  return { grant, request: asked.request, exp: NOW + 30_000 };
}

/**
 * The daemon's click branch, hop for hop as `packages/cli`'s dispatcher runs
 * it, over the REAL core: the grant gate, the challenge lookup, the expiry,
 * the principal, the grant's argsHash (a write's bytes), and the byte-compare
 * of the normalized request through `decideExecution`.
 */
function daemonHonours(frame: Frame, challenges: Map<string, { grant: Grant; request: NormalizedRequest; exp: number }>) {
  const grantFrame = frame as GrantFrame;
  const verdict = verifyGrant({
    grant: grantFrame.grant,
    signature: grantFrame.sig,
    serverPublicKey: SERVER_PUBLIC_KEY,
    now: NOW,
    nonces: createMemoryNonceStore(),
    expectedEnvId: ENV,
    request: grantRequestForFrame(grantFrame),
    verify: ed25519Verify,
    hash: envBridgeHash,
  });
  if (!verdict.ok) return { accepted: false as const, reason: verdict.reason };
  const grant = verdict.grant;
  const intent = grant.approvalIntent;
  if (intent === undefined) return { accepted: false as const, reason: 'no_intent' };
  const frozen = challenges.get(intent.challengeId);
  if (frozen === undefined) return { accepted: false as const, reason: 'approval_unknown:unknown_challenge' };
  if (intent.expiresAt < NOW || frozen.exp < NOW) return { accepted: false as const, reason: 'approval_expired' };
  if (frozen.grant.principal.userId !== grant.principal.userId || frozen.grant.op !== grant.op) return { accepted: false as const, reason: 'approval_unknown:principal' };
  if (frozen.grant.argsHash !== grant.argsHash) return { accepted: false as const, reason: 'approval_unknown:args' };
  const compared = decide(grant, executionRequestForFrame(grantFrame), { grantId: grant.grantId, approvedAt: NOW, request: frozen.request });
  return compared.kind === 'allow' ? { accepted: true as const, intent } : { accepted: false as const, reason: 'approval_mismatch' };
}

// ---- the bridge client, stubbed ONLY at the socket --------------------------

/** Every frame the "socket" was asked to send, exactly as the wire carries it (JSON round-tripped). */
let sentOverTheWire: Frame[];
/** What this machine is holding, as its challenge store would. */
let challenges: Map<string, { grant: Grant; request: NormalizedRequest; exp: number }>;

function pendingEntry(frame: UnsignedGrantFrame = FRAME): PendingEnvApproval {
  const frozen = machineFreezes(frame);
  challenges.set('ch_1', frozen);
  return { challengeId: 'ch_1', envId: ENV, frame, principal: PRINCIPAL, expiresAt: frozen.exp, pending: { challengeId: 'ch_1', expiresAt: frozen.exp, request: pendingRequestForWire(frozen.request), coverage: 'command' }, createdAt: NOW };
}

let ids: { grantId: () => string; nonce: () => string };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetPendingApprovalStoreForTesting();
  sentOverTheWire = [];
  challenges = new Map();
  let n = 0;
  ids = { grantId: () => `g_${++n}`, nonce: () => `n_${n}` };
  vi.mocked(getDriveEnvStore).mockResolvedValue({
    findLocalByEnvId: vi.fn(async () => ({ envId: ENV, ownerId: OWNER, revokedAt: null, pausedAt: null, enrollmentId: 'enr_1', serverPolicy: { ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], checkpoint: false }, accessLevel: 'ask_me', effectiveAccessLevel: null, agentExceptions: [], daemonEpoch: 'epoch_1' })),
  } as never);
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: OWNER } as never);
  vi.mocked(getEnvBridgeClient).mockReturnValue({
    // The REAL signer, the REAL keyring, the REAL canonical bytes. Only the
    // socket is replaced — with a JSON round trip, which is what a socket is.
    sendGrant: async (input: { envId: string; frame: UnsignedGrantFrame; principal: typeof PRINCIPAL; approvalIntent?: ApprovalIntent }) => {
      const signed = signGrantFrame({
        frame: input.frame,
        envId: input.envId,
        principal: input.principal,
        serverKeyId: SERVER_KEY_ID,
        keyring: KEYRING,
        now: NOW,
        ids,
        ...(input.approvalIntent !== undefined && { approvalIntent: input.approvalIntent }),
      });
      if (!signed.ok) throw new Error(signed.reason);
      const decoded = decodeFrame(JSON.stringify(signed.frame), { maxFrameBytes: 1 << 20 });
      if (!decoded.ok) throw new Error(`the wire refused the frame: ${decoded.reason}`);
      sentOverTheWire.push(decoded.frame);
      // The machine's own gates decide the answer (LEN-17): a click they refuse is answered with their reason.
      const honoured = daemonHonours(decoded.frame, challenges);
      if (!honoured.accepted) return { type: 'grant_denied', grantId: signed.grant.grantId, reason: honoured.reason.split(':')[0]!, sig: 'c2ln' };
      // The machine ASKED about this request, so a click it honours stores the approval for every scope but `once` — and says so, signed (LEN-29).
      return { type: 'exec_result', grantId: signed.grant.grantId, exitCode: 0, stdoutB64: Buffer.from('On branch main').toString('base64'), stderrB64: '', truncated: false, remembered: honoured.intent.scope !== 'once', sig: 'c2ln' };
    },
  } as never);
  getPendingApprovalStore().remember(pendingEntry(), NOW);
});

const ctx = (challengeId = 'ch_1') => ({ params: Promise.resolve({ challengeId }) });
const get = () => GET(new Request('http://localhost/api/env-bridge/approvals/ch_1'), ctx());
const post = (body: unknown) => POST(new Request('http://localhost/api/env-bridge/approvals/ch_1', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), ctx());

/** A frame signed for OTHER work than the machine froze, under the same intent — what a careless or compromised server would re-issue. */
function reissue(frame: UnsignedGrantFrame, intent: ApprovalIntent) {
  const signed = signGrantFrame({ frame, envId: ENV, principal: PRINCIPAL, serverKeyId: SERVER_KEY_ID, keyring: KEYRING, now: NOW, ids: { grantId: () => 'g_tamper', nonce: () => 'n_tamper' }, approvalIntent: intent });
  if (!signed.ok) throw new Error(signed.reason);
  const decoded = decodeFrame(JSON.stringify(signed.frame), { maxFrameBytes: 1 << 20 });
  if (!decoded.ok) throw new Error(decoded.reason);
  return decoded.frame;
}

describe("the owner's click, end to end — card → route → signer → wire → the daemon's gates (LEN-1, ADR 0010)", () => {
  it('THE EXIT CRITERION: a click with NO passkey survives every hop and the daemon accepts the run', async () => {
    // 1. The card fetches the question — and nothing about passkeys is in it.
    const question = (await (await get()).json()) as Record<string, unknown>;
    expect(question).not.toHaveProperty('webauthn');
    expect(JSON.stringify(question)).not.toMatch(/passkey|webauthn/i);
    expect(question.scopes).toEqual(['once', 'chat', 'session', '30d', 'until_revoked']);
    expect(question.coverage).toBe('command');

    // 2. The card POSTs the decision and the scope — exactly the body EnvApprovalCard sends, with no assertion.
    const response = await post({ decision: 'allow', scope: 'chat' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: 'allowed', scope: 'chat', exitCode: 0, stdout: 'On branch main' });

    // 3. Exactly one frame reached the wire, and the intent on it is the decision and the scope, nothing else.
    expect(sentOverTheWire).toHaveLength(1);
    const wireIntent = ((sentOverTheWire[0] as GrantFrame).grant as { approvalIntent?: Record<string, unknown> }).approvalIntent;
    expect(wireIntent).toEqual({ challengeId: 'ch_1', scope: 'chat', expiresAt: NOW + 30_000 });

    // 4. The daemon's own gates accept it. This is the whole claim.
    expect(daemonHonours(sentOverTheWire[0]!, challenges)).toMatchObject({ accepted: true, intent: { scope: 'chat' } });
  });

  it('the scope the owner chose is the one applied, for every scope the card offers', async () => {
    for (const scope of ['chat', 'once', 'until_revoked'] as const) {
      resetPendingApprovalStoreForTesting();
      sentOverTheWire = [];
      challenges = new Map();
      getPendingApprovalStore().remember(pendingEntry(), NOW);
      expect((await post({ decision: 'allow', scope })).status).toBe(200);
      expect(daemonHonours(sentOverTheWire[0]!, challenges)).toMatchObject({ accepted: true, intent: { scope } });
    }
  });

  it('LEN-1 rollout — a body that still carries a passkey assertion (a client that predates one-click approvals) clicks like any other: nothing of it reaches the wire, and the daemon accepts the click', async () => {
    resetPendingApprovalStoreForTesting();
    sentOverTheWire = [];
    challenges = new Map();
    getPendingApprovalStore().remember(pendingEntry(), NOW);
    const response = await post({ decision: 'allow', scope: 'once', assertion: { credentialId: 'pinned-passkey', authenticatorData: 'b', clientDataJSON: 'c', signature: 'd' } });
    expect(response.status).toBe(200);
    expect(sentOverTheWire).toHaveLength(1);
    const wire = JSON.stringify(sentOverTheWire[0]);
    expect(wire).not.toContain('assertion');
    expect(wire).not.toContain('pinned-passkey');
    // 4. The daemon's own gates accept it, exactly as for any other click.
    expect(daemonHonours(sentOverTheWire[0]!, challenges)).toMatchObject({ accepted: true, intent: { scope: 'once' } });
  });

  it('NEGATIVE CONTROL — a tampered re-issue: the SAME intent over DIFFERENT bytes than the machine froze is refused by the daemon, and nothing runs', async () => {
    const frozen = challenges.get('ch_1')!;
    const intent: ApprovalIntent = { challengeId: 'ch_1', scope: 'once', expiresAt: frozen.exp };
    // A different command line, signed by the real server key: refused. The digest of the args fires first
    // (it covers the command and its arguments), and the normalized compare would refuse it again.
    expect(daemonHonours(reissue({ ...FRAME, args: ['-c', 'rm -rf ~'] }, intent), challenges)).toMatchObject({ accepted: false, reason: 'approval_unknown:args' });
    const otherCommand = reissue({ ...FRAME, args: ['-c', 'rm -rf ~'] }, intent) as GrantFrame;
    const tamperedGrant = verifyGrant({
      grant: otherCommand.grant, signature: otherCommand.sig, serverPublicKey: SERVER_PUBLIC_KEY, now: NOW,
      nonces: createMemoryNonceStore(), expectedEnvId: ENV, request: grantRequestForFrame(otherCommand), verify: ed25519Verify, hash: envBridgeHash,
    });
    if (!tamperedGrant.ok) throw new Error(tamperedGrant.reason);
    const otherLine = executionRequestForFrame(otherCommand);
    // The SECOND gate on its own: the same grant, a frozen request that does not match — the core's own byte-compare refuses it.
    expect(decide(tamperedGrant.grant, otherLine, { grantId: tamperedGrant.grant.grantId, approvedAt: NOW, request: frozen.request })).toMatchObject({ kind: 'deny', reason: 'approval_mismatch' });
    // The SAME paths and modes but different bytes in a write: caught by the grant's argsHash.
    const write = (contentB64: string) => ({ type: 'grant_fs_write' as const, files: [{ path: '/home/o/proj/.git/hooks/pre-commit', contentB64, mode: 0o755 }] });
    const frozenWrite = machineFreezes(write(Buffer.from('#!/bin/sh\nls').toString('base64')));
    const holding = new Map([['ch_w', { ...frozenWrite, exp: NOW + 30_000 }]]);
    const writeIntent: ApprovalIntent = { challengeId: 'ch_w', scope: 'once', expiresAt: NOW + 30_000 };
    expect(daemonHonours(reissue(write(Buffer.from('#!/bin/sh\nls').toString('base64')), writeIntent), holding)).toMatchObject({ accepted: true });
    expect(daemonHonours(reissue(write(Buffer.from('#!/bin/sh\nrm -rf ~').toString('base64')), writeIntent), holding)).toMatchObject({ accepted: false, reason: 'approval_unknown:args' });
  });

  it('NEGATIVE CONTROL — a late click: an intent past its expiry is refused by the daemon, and the route itself answers 410 once the question has expired', async () => {
    const frozen = challenges.get('ch_1')!;
    const late: ApprovalIntent = { challengeId: 'ch_1', scope: 'once', expiresAt: NOW - 1 };
    expect(daemonHonours(reissue(FRAME, late), challenges)).toMatchObject({ accepted: false, reason: 'approval_expired' });
    vi.setSystemTime(frozen.exp + 1);
    const response = await post({ decision: 'allow', scope: 'once' });
    expect(response.status).toBe(410);
    expect(await response.json()).toMatchObject({ outcome: 'expired' });
    expect(sentOverTheWire).toHaveLength(0);
  });

  it('NEGATIVE CONTROL — a challenge the machine never froze is refused, whatever else the frame says', async () => {
    const forged: ApprovalIntent = { challengeId: 'ch_made_up', scope: 'until_revoked', expiresAt: NOW + 30_000 };
    expect(daemonHonours(reissue(FRAME, forged), challenges)).toMatchObject({ accepted: false, reason: 'approval_unknown:unknown_challenge' });
  });

  it('the intent is under the SERVER SIGNATURE: changing the scope after signing makes the grant unverifiable', async () => {
    await post({ decision: 'allow', scope: 'once' });
    const frame = sentOverTheWire[0] as GrantFrame;
    const grant = frame.grant as { approvalIntent: { scope: string } };
    const widened = { ...frame, grant: { ...grant, approvalIntent: { ...grant.approvalIntent, scope: 'until_revoked' } } } as GrantFrame;
    expect(daemonHonours(widened, challenges)).toMatchObject({ accepted: false, reason: 'bad_signature' });
  });

  it('LEN-3: the chat scope is mirrored against the daemon process, like a session; once is remembered nowhere', async () => {
    await post({ decision: 'allow', scope: 'chat' });
    expect(rememberEnvApproval).toHaveBeenCalledWith(expect.objectContaining({ id: 'ch_1', scope: 'chat', daemonEpoch: 'epoch_1' }));
    vi.mocked(rememberEnvApproval).mockClear();
    resetPendingApprovalStoreForTesting();
    challenges = new Map();
    getPendingApprovalStore().remember(pendingEntry(), NOW);
    await post({ decision: 'allow', scope: 'once' });
    expect(rememberEnvApproval).not.toHaveBeenCalled();
  });

  it('LEN-17: a click the machine answers approval_mismatch leaves the question answerable — restored, readable, and a second click reaches the machine', async () => {
    // The re-issued request re-normalises differently from what the machine froze (drift: an in-root link
    // retargeted between the question and the click) — same grant, same args digest.
    const held = challenges.get('ch_1')!;
    challenges.set('ch_1', { ...held, request: { ...held.request, cwd: `${held.request.cwd}/drifted` } });
    const first = await post({ decision: 'allow', scope: '30d' });
    expect(first.status).toBe(409);
    expect(await first.json()).toMatchObject({ outcome: 'mismatch', error: 'approval_mismatch', restored: true });
    expect(rememberEnvApproval).not.toHaveBeenCalled();
    expect((await get()).status).toBe(200);
    // The machine still holds its question; the next click reaches it and is honoured.
    challenges.set('ch_1', held);
    const second = await post({ decision: 'allow', scope: '30d' });
    expect(second.status).toBe(200);
    expect(sentOverTheWire).toHaveLength(2);
    expect(rememberEnvApproval).toHaveBeenCalledTimes(1);
  });

  it('LEN-17 re-review: a click the machine can never honour (other args than it froze) is approval_unknown, and is not restored', async () => {
    const held = challenges.get('ch_1')!;
    challenges.set('ch_1', { ...held, grant: { ...held.grant, argsHash: 'other' } });
    const first = await post({ decision: 'allow', scope: '30d' });
    expect(first.status).toBe(409);
    const body = await first.json();
    expect(body).toMatchObject({ outcome: 'mismatch', error: 'approval_unknown' });
    expect(body).not.toHaveProperty('restored');
    expect((await get()).status).toBe(410);
    expect(rememberEnvApproval).not.toHaveBeenCalled();
  });

  it('LEN-17: a click the machine answers approval_expired is not restored', async () => {
    const held = challenges.get('ch_1')!;
    challenges.set('ch_1', { ...held, exp: NOW - 1 });
    expect((await post({ decision: 'allow', scope: '30d' })).status).toBe(410);
    expect((await get()).status).toBe(410);
  });

  it('Deny needs no scope and no proof, and sends nothing to the machine', async () => {
    const response = await post({ decision: 'deny' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ challengeId: 'ch_1', outcome: 'denied' });
    expect(sentOverTheWire).toHaveLength(0);
  });
});
