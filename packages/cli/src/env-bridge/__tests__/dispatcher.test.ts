import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, createPrivateKey, generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import { canonicalizeArgs, decodeBase64, encodeGrant, verifyGrant, type ApprovalIntent, type Grant } from '@pagespace/lib/env-bridge/grant';
import { grantRequestForFrame, type GrantFrame } from '@pagespace/lib/env-bridge/grant-args';
import { decideExecution, type NormalizedRequest } from '@pagespace/lib/env-bridge/decide-execution';
import { encodeAccessLevelForSigning, encodePauseForSigning, encodeApprovalRevokeForSigning, encodeRevokeForSigning, verifyMachineResult, type AccessLevelFrame, type MachineResultFrame } from '@pagespace/lib/env-bridge/machine-signatures';
import { execOutputCeiling, fsReadContentCeiling, type Frame } from '@pagespace/lib/env-bridge/frame-codec';
import type { MachinePolicy } from '@pagespace/lib/env-bridge/policy-types';
import type { PathProbe } from '@pagespace/lib/env-bridge/confine-path';
import { createDispatcher, daemonCapabilities, type AccessLevelApplied, type DispatcherDeps } from '../dispatcher.js';
import { describeAppliedAccessLevel } from '../../commands/env/connect.js';
import type { PtySessions } from '../pty-sessions.js';
import { platformPaths } from '../platform-paths.js';
import { createDaemonNonceStore } from '../nonce-store.js';
import { createApprovalsStore, type ApprovalsStore } from '../approvals-store.js';
import { createChallengeStore, type ChallengeStore } from '../challenge-store.js';
import { generateMachineKeypair, signWithMachineKey } from '../keypair.js';
import { ed25519Verify, envBridgeHash } from '../crypto.js';
import { pendingRequestForWire } from '../lib-core.js';
import type { AuditEntry } from '../audit-log.js';
import type { ExecRunner } from '../exec-runner.js';
import type { FsRunner } from '../fs-runner.js';
import { renderAskPrompt, type AskInput, type AskPrompter } from '../ask.js';

// ---- a real server key and a real machine key -------------------------------
const serverPair = generateKeyPairSync('ed25519');
const serverPublicKey = new Uint8Array(serverPair.publicKey.export({ type: 'spki', format: 'der' }));
const serverKeyId = createHash('sha256').update(serverPublicKey).digest('hex').slice(0, 16);
const serverSign = (bytes: Uint8Array) => Buffer.from(nodeSign(null, bytes, serverPair.privateKey)).toString("base64");
const machine = generateMachineKeypair();
const machinePublicKey = decodeBase64(machine.publicKey)!;

const ENV_ID = 'env_1';
const ENROLLMENT_ID = 'enr_1';
const STARTED_AT = Date.parse('2026-09-06T10:00:00.000Z');
const NOW = STARTED_AT + 5_000;
const PRINCIPAL = { userId: 'u1', sessionId: 's1', conversationId: 'c1' };
const ROOT = '/real/proj';

// ---------------------------------------------------------------------------
// The computer's ACCESS LEVEL (LEN-8), as PageSpace sends it: a frame signed
// by the pinned server key. The dispatcher starts at the default (Ask me)
// unless a test seeds another level, exactly as the production daemon does.
// ---------------------------------------------------------------------------
const HOME = '/real/home';
let levelCounter = 0;
function levelFrame(level: 'files_only' | 'ask_me' | 'full_access', over: { issuedAt?: number; keyId?: string; sig?: string } = {}): AccessLevelFrame {
  const issuedAt = over.issuedAt ?? NOW + ++levelCounter;
  return { type: 'access_level', issuedAt, level, sig: over.sig ?? serverSign(encodeAccessLevelForSigning({ envId: ENV_ID, enrollmentId: ENROLLMENT_ID, keyId: over.keyId ?? serverKeyId, issuedAt, level })) };
}

const POLICY: MachinePolicy = { mode: 'allowlist', principals: ['u1'], ops: ['exec', 'fs_read', 'fs_write'], roots: [ROOT], envAllowlist: ['CI'], maxBytes: 4096, maxTimeoutMs: 10_000 };
const ASK_POLICY: MachinePolicy = { ...POLICY, mode: 'ask', ops: [] };

type UnsignedGrantFrame = { [K in GrantFrame['type']]: Omit<Extract<GrantFrame, { type: K }>, 'grant' | 'sig'> }[GrantFrame['type']];

let grantCounter = 0;
beforeEach(() => {
  grantCounter = 0;
});
function signedGrant(unsigned: UnsignedGrantFrame, overrides: Partial<Grant> = {}): GrantFrame {
  grantCounter += 1;
  const provisional = { ...unsigned, grant: {}, sig: '' } as unknown as GrantFrame;
  const request = grantRequestForFrame(provisional);
  const grant: Grant = {
    grantId: `grant_${grantCounter}`,
    envId: ENV_ID,
    principal: PRINCIPAL,
    op: request.op,
    argsHash: envBridgeHash(canonicalizeArgs(request.args)),
    iat: NOW - 1_000,
    exp: NOW + 30_000,
    nonce: `nonce_${grantCounter}`,
    ...overrides,
  };
  return { ...unsigned, grant: { ...grant, principal: { ...grant.principal } }, sig: serverSign(encodeGrant(grant)) } as unknown as GrantFrame;
}

const execFrame = (extra: Partial<Extract<GrantFrame, { type: 'grant_exec' }>> = {}) => signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' }, ...extra });

function fakeProbe(existing: Record<string, string> = { [ROOT]: ROOT, [`${ROOT}/file`]: `${ROOT}/file` }): PathProbe & { existing: Record<string, string> } {
  const probe = { existing, realpath: (path: string) => probe.existing[path] ?? null, isSymlink: () => false };
  return probe;
}

function harness(overrides: Partial<DispatcherDeps> = {}) {
  const audits: AuditEntry[] = [];
  const spawnRun = vi.fn(async (request: NormalizedRequest) => ({ exitCode: 0, stdout: Buffer.from(`ran ${request.cmd}`), stderr: Buffer.alloc(0), truncated: false, timedOut: false }));
  const execRunner: ExecRunner = { run: spawnRun, killAll: () => 0, liveCount: () => 0 };
  const fsRunner: FsRunner = { read: vi.fn(async () => ({ kind: 'read' as const, found: true, contentB64: 'aGk=' })), write: vi.fn(async () => ({ kind: 'write' as const, ok: true })) };
  const deps: DispatcherDeps = {
    envId: ENV_ID,
    enrollmentId: ENROLLMENT_ID,
    serverKeyId,
    serverPublicKey,
    privateKey: machine.privateKey,
    sign: signWithMachineKey,
    verify: ed25519Verify,
    hash: envBridgeHash,
    now: () => NOW,
    startedAt: STARTED_AT,
    nonces: createDaemonNonceStore(),
    policy: () => POLICY,
    probe: fakeProbe(),
    execRunner,
    fsRunner,
    audit: { record: async (entry) => void audits.push(entry) },
    ask: null,
    // The rows written before access levels existed are about a machine whose
    // policy alone decided — a policy that lists commands ran them unprompted.
    // They run at Full access, the level at which that is true; a row that
    // means another level says so with `initialAccessLevel`.
    initialAccessLevel: 'full_access',
    homedir: HOME,
    log: () => undefined,
    limits: { maxFrameBytes: 1024 * 1024 },
    ...overrides,
  };
  return { deps, audits, spawnRun, fsRunner, dispatcher: createDispatcher(deps) };
}

const verified = (frame: Frame) => verifyMachineResult({ frame: frame as MachineResultFrame, machinePublicKey, verify: ed25519Verify, hash: envBridgeHash });

describe('dispatcher — every grant: verifyGrant → decideExecution → runner ONLY on allow; every reply signed; every decision audited', () => {
  it('R1: given NO policy file (null), should deny every grant `no_policy`, audit it, answer a signed grant_denied, and never touch the runner', async () => {
    const h = harness({ policy: () => null });
    const result = await h.dispatcher.handle(execFrame());
    expect(result).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'no_policy', grantId: 'grant_1' } });
    expect(h.audits).toEqual([expect.objectContaining({ grantId: 'grant_1', op: 'exec', verdict: 'deny:no_policy', principal: PRINCIPAL })]);
    expect(h.spawnRun).not.toHaveBeenCalled();
    expect(verified((result as { frame: Frame }).frame)).toMatchObject({ ok: true });
  });

  it('R3: given a valid grant for a principal not in the policy, should deny `principal_not_allowed`, audit, and NOT call the runner (explicit negative)', async () => {
    const h = harness();
    const frame = signedGrant({ type: 'grant_exec', cmd: 'tool' }, { principal: { ...PRINCIPAL, userId: 'stranger' } });
    const result = await h.dispatcher.handle(frame);
    expect(result).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'principal_not_allowed' } });
    expect(h.audits[0]?.verdict).toBe('deny:principal_not_allowed');
    expect(h.spawnRun).not.toHaveBeenCalled();
  });

  it('CONTROL for R1/R3: the same harness DOES reach the runner on allow, so the negatives above are not vacuous', async () => {
    const h = harness();
    const result = await h.dispatcher.handle(execFrame());
    expect(h.spawnRun).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ kind: 'reply', frame: { type: 'exec_result', grantId: 'grant_1', exitCode: 0, truncated: false } });
    expect(Buffer.from((result as { frame: { stdoutB64: string } }).frame.stdoutB64, 'base64').toString()).toBe('ran tool');
    expect(h.audits[0]).toMatchObject({ verdict: 'allow', exitCode: 0, argsHash: expect.any(String) });
    expect(verified((result as { frame: Frame }).frame)).toMatchObject({ ok: true });
  });

  it('R6: given a grant whose env carries LD_PRELOAD, the runner must receive the NORMALIZED env only (scrubbed to the allowlist)', async () => {
    const h = harness();
    await h.dispatcher.handle(execFrame({ env: { CI: '1', LD_PRELOAD: '/evil.so', HOME: '/x' } }));
    expect(h.spawnRun).toHaveBeenCalledTimes(1);
    const request = h.spawnRun.mock.calls[0]![0];
    expect(request.env).toEqual({ CI: '1' });
    expect(request.cwd).toBe(ROOT);
    expect(request.timeoutMs).toBe(10_000);
    expect(request.maxBytes).toBe(4096);
  });

  it('given a tampered grant (signature over different bytes), should deny bad_signature and burn no nonce', async () => {
    const h = harness();
    const frame = execFrame();
    const tampered = { ...frame, grant: { ...frame.grant, exp: (frame.grant.exp as number) + 1 } } as GrantFrame;
    expect(await h.dispatcher.handle(tampered)).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'bad_signature' } });
    expect(h.deps.nonces.has('nonce_1')).toBe(false);
    expect(h.spawnRun).not.toHaveBeenCalled();
  });

  it('given a grant for another env, should deny wrong_env', async () => {
    const h = harness();
    expect(await h.dispatcher.handle(execFrame({}) && signedGrant({ type: 'grant_exec', cmd: 'tool' }, { envId: 'env_other' }))).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'wrong_env' } });
  });

  it('given a malformed grant (extra field), should deny `malformed` with the grantId it carried, or "unknown" when there is none', async () => {
    const h = harness();
    const frame = execFrame();
    expect(await h.dispatcher.handle({ ...frame, grant: { ...frame.grant, isAdmin: true } } as GrantFrame)).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'malformed', grantId: 'grant_1' } });
    expect(await h.dispatcher.handle({ ...frame, grant: {} } as GrantFrame)).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'malformed', grantId: 'unknown' } });
  });

  it('given the same grant twice, should run once and deny the replay', async () => {
    const h = harness();
    const frame = execFrame();
    await h.dispatcher.handle(frame);
    expect(await h.dispatcher.handle(frame)).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'replayed' } });
    expect(h.spawnRun).toHaveBeenCalledTimes(1);
  });

  it('C6: given a grant issued before this daemon started (minus skew), should deny `predates_daemon` even though its nonce is unknown here', async () => {
    const h = harness();
    const frame = signedGrant({ type: 'grant_exec', cmd: 'tool' }, { iat: STARTED_AT - 31_000, exp: NOW + 10_000 });
    expect(await h.dispatcher.handle(frame)).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'predates_daemon' } });
    expect(h.audits[0]?.verdict).toBe('deny:predates_daemon');
    expect(h.spawnRun).not.toHaveBeenCalled();
  });

  describe('grant_pty_open (M2)', () => {
    const EPH = Buffer.alloc(32, 7).toString('base64');
    const ptyFrame = () => signedGrant({ type: 'grant_pty_open', cols: 80, rows: 24, ephPub: EPH });
    function fakePty(outcome: ReturnType<PtySessions['open']> = { ok: true, sessionId: 'pty_1', ephPub: Buffer.alloc(32, 9).toString('base64'), start: vi.fn(), abort: vi.fn() }) {
      const open = vi.fn<PtySessions['open']>(() => outcome);
      const pty: PtySessions = { open, handle: vi.fn(async () => null), killAll: vi.fn(() => 2), liveCount: () => 0 };
      return { pty, open, outcome };
    }

    it('given a daemon with NO pty runner, should advertise pty:false and deny op_not_advertised (the core decides, not a short-circuit)', async () => {
      const h = harness({ policy: () => ({ ...POLICY, ops: [...POLICY.ops, 'pty_open'] }) });
      expect(daemonCapabilities(false)).toEqual({ shell: true, pty: false, fs: true, checkpoint: false });
      expect(await h.dispatcher.handle(ptyFrame())).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'op_not_advertised' } });
    });

    it('given an allowed pty_open, should open a session with the SIGNED server key and answer a machine-signed pty_opened whose `after` starts the terminal', async () => {
      const { pty, open, outcome } = fakePty();
      const h = harness({ pty, policy: () => ({ ...POLICY, ops: [...POLICY.ops, 'pty_open'] }) });
      const result = await h.dispatcher.handle(ptyFrame());
      expect(result).toMatchObject({ kind: 'reply', frame: { type: 'pty_opened', grantId: 'grant_1', sessionId: 'pty_1' } });
      expect(verified((result as { frame: Frame }).frame)).toMatchObject({ ok: true });
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ cols: 80, rows: 24, serverEphPub: EPH, request: expect.objectContaining({ op: 'pty_open', cwd: ROOT }) }));
      // Nothing streams before the reply is sent: the caller runs `after` once it is on the wire.
      expect(outcome.ok && outcome.start).not.toHaveBeenCalled();
      (result as { after?: () => void }).after?.();
      expect(outcome.ok && outcome.start).toHaveBeenCalledTimes(1);
      expect(h.audits[0]?.verdict).toBe('allow:pty:pty_1');
      // A reply that never reaches the server (its socket closed meanwhile) undoes the open instead.
      expect((result as { abandon?: () => void }).abandon).toBe(outcome.ok ? outcome.abort : undefined);
    });

    it('given pty_open NOT pre-approved (ask mode, no terminal), should freeze it under a chat challenge — a terminal always needs the owner', async () => {
      const { pty, open } = fakePty();
      const h = harness({ pty, policy: () => ASK_POLICY, challenges: createChallengeStore({ newId: () => 'ch_pty' }) });
      const result = await h.dispatcher.handle(ptyFrame());
      expect(result).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'ask_pending:ch_pty', pending: { request: { op: 'pty_open' } } } });
      expect(open).not.toHaveBeenCalled();
    });

    it('given the session layer refuses the key exchange, should deny with its reason and open nothing', async () => {
      const { pty } = fakePty({ ok: false, reason: 'bad_key_exchange' });
      const h = harness({ pty, policy: () => ({ ...POLICY, ops: [...POLICY.ops, 'pty_open'] }) });
      expect(await h.dispatcher.handle(ptyFrame())).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'bad_key_exchange' } });
    });

    it('a verified STOP counts the terminals it killed in the signed pause_result', async () => {
      const { pty } = fakePty();
      const h = harness({ pty });
      const issuedAt = NOW;
      const frame = { type: 'pause' as const, issuedAt, pausedAt: NOW, sig: serverSign(encodePauseForSigning({ envId: ENV_ID, enrollmentId: ENROLLMENT_ID, keyId: serverKeyId, issuedAt, pausedAt: NOW })) };
      expect(await h.dispatcher.handle(frame)).toMatchObject({ kind: 'paused', killed: 2 });
      expect(pty.killAll).toHaveBeenCalledTimes(1);
    });

    it('pty stream frames go to the session layer (which authenticates them); its refusal is reported as dropped', async () => {
      const { pty } = fakePty();
      (pty.handle as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null).mockResolvedValueOnce('pty_bad_mac');
      const h = harness({ pty, policy: () => ({ ...POLICY, ops: [...POLICY.ops, 'pty_open'] }) });
      const input = { type: 'pty_input' as const, sessionId: 'pty_1', seq: 0, dataB64: '', mac: 'AAAA' };
      expect(await h.dispatcher.handle(input)).toEqual({ kind: 'handled' });
      expect(await h.dispatcher.handle({ ...input, seq: 1 })).toEqual({ kind: 'dropped', reason: 'pty_bad_mac' });
    });
  });

  it('given a cwd outside every root, should deny cwd_denied — nothing runs', async () => {
    const h = harness({ probe: fakeProbe({ [ROOT]: ROOT, '/etc': '/etc' }) });
    expect(await h.dispatcher.handle(execFrame({ cwd: '/etc' }))).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'cwd_denied' } });
    expect(h.spawnRun).not.toHaveBeenCalled();
  });

  it('fs_read: given an allow, should read the CONFINED path through the fs runner and answer a signed fs_read_result', async () => {
    const h = harness();
    const result = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_read', paths: [`${ROOT}/file`] }));
    expect(h.fsRunner.read).toHaveBeenCalledWith(expect.objectContaining({ op: 'fs_read', paths: [`${ROOT}/file`] }), expect.objectContaining({ roots: [ROOT] }));
    expect(result).toMatchObject({ kind: 'reply', frame: { type: 'fs_read_result', found: true, contentB64: 'aGk=' } });
    expect(verified((result as { frame: Frame }).frame)).toMatchObject({ ok: true });
  });

  it('fs_write: given an allow, should hand the runner the confined paths AND the signed file contents in order, and answer fs_write_result', async () => {
    const h = harness();
    const result = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [{ path: `${ROOT}/file`, contentB64: 'aGk=', mode: 0o600 }] }));
    expect(h.fsRunner.write).toHaveBeenCalledWith(expect.objectContaining({ paths: [`${ROOT}/file`] }), [{ contentB64: 'aGk=', mode: 0o600 }], { roots: [ROOT] });
    expect(result).toMatchObject({ kind: 'reply', frame: { type: 'fs_write_result', ok: true } });
  });

  describe('A5: the machine\'s audit line names the resolved paths', () => {
    it('given an allowed fs_write, should audit the CONFINED path it wrote', async () => {
      const h = harness();
      await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [{ path: `${ROOT}/file`, contentB64: 'aGk=', mode: 0o600 }] }));
      expect(h.audits.at(-1)).toMatchObject({ op: 'fs_write', verdict: 'allow', paths: [`${ROOT}/file`] });
    });

    it('given an allowed fs_read, should audit the resolved path it read', async () => {
      const h = harness();
      await h.dispatcher.handle(signedGrant({ type: 'grant_fs_read', paths: [`${ROOT}/file`] }));
      expect(h.audits.at(-1)).toMatchObject({ op: 'fs_read', verdict: 'allow', paths: [`${ROOT}/file`] });
    });

    it('given a path that RESOLVES elsewhere (a symlink inside the root), should audit the CONFINED path, not the one the server named', async () => {
      const probe = fakeProbe({ [ROOT]: ROOT, [`${ROOT}/link`]: `${ROOT}/real.txt` });
      const h = harness({ probe });
      await h.dispatcher.handle(signedGrant({ type: 'grant_fs_read', paths: [`${ROOT}/link`] }));
      expect(h.audits.at(-1)).toMatchObject({ verdict: 'allow', paths: [`${ROOT}/real.txt`] });
    });

    it('given a REFUSED fs op, should still name the path — a refusal that says nothing about WHAT was refused is not a record', async () => {
      const h = harness();
      await h.dispatcher.handle(signedGrant({ type: 'grant_fs_read', paths: ['/etc/passwd'] }));
      expect(h.audits.at(-1)).toMatchObject({ verdict: 'deny:path_denied', paths: ['/etc/passwd'] });
    });

    it('given an exec, should not gain a paths field it has no use for', async () => {
      const h = harness();
      await h.dispatcher.handle(execFrame());
      expect(h.audits.at(-1)?.paths ?? null).toBeNull();
    });
  });

  it('fs_read: given the runner reports unsupported (multi path), should deny `unsupported_multi_path_read`', async () => {
    const h = harness();
    (h.fsRunner.read as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ kind: 'unsupported', reason: 'multi_path_read' });
    expect(await h.dispatcher.handle(signedGrant({ type: 'grant_fs_read', paths: [`${ROOT}/file`, `${ROOT}/file`] }))).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'unsupported_multi_path_read' } });
  });

  it('D: the runner\'s maxBytes is clamped to execOutputCeiling(frame limit) so a completed command\'s signed reply always decodes on the server', async () => {
    const h = harness({ policy: () => ({ ...POLICY, maxBytes: 50 * 1024 * 1024 }), limits: { maxFrameBytes: 64 * 1024 } });
    await h.dispatcher.handle(execFrame({ maxBytes: 50 * 1024 * 1024 }));
    const request = h.spawnRun.mock.calls[0]![0];
    expect(request.maxBytes).toBe(execOutputCeiling({ maxFrameBytes: 64 * 1024 }));
    expect(request.clamped).toBe(true);
  });

  it('D: a policy cap already below the frame ceiling is left alone', async () => {
    const h = harness();
    await h.dispatcher.handle(execFrame());
    expect(h.spawnRun.mock.calls[0]![0].maxBytes).toBe(4096);
  });

  it('P2: given the fs runner reports too_large, should deny `too_large` (the codec has no truncation marker for reads)', async () => {
    const h = harness();
    (h.fsRunner.read as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ kind: 'too_large', size: 5_000_000, maxContentBytes: 786_048 });
    expect(await h.dispatcher.handle(signedGrant({ type: 'grant_fs_read', paths: [`${ROOT}/file`] }))).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'too_large' } });
    expect(h.audits[0]?.verdict).toMatch(/^deny:too_large:5000000>786048$/);
  });

  it('P2: the fs runner receives the policy roots and a content ceiling derived from the frame limit', async () => {
    const h = harness();
    await h.dispatcher.handle(signedGrant({ type: 'grant_fs_read', paths: [`${ROOT}/file`] }));
    expect(h.fsRunner.read).toHaveBeenCalledWith(expect.anything(), { roots: [ROOT], maxContentBytes: fsReadContentCeiling({ maxFrameBytes: 1024 * 1024 }) });
    await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [{ path: `${ROOT}/file`, contentB64: 'aGk=' }] }));
    expect(h.fsRunner.write).toHaveBeenCalledWith(expect.anything(), expect.anything(), { roots: [ROOT] });
  });

  it('P2: expired nonces are evicted as part of grant processing, so the store stays bounded over a long-running daemon', async () => {
    let now = NOW;
    const h = harness({ now: () => now });
    for (let i = 0; i < 20; i += 1) {
      await h.dispatcher.handle(signedGrant({ type: 'grant_exec', cmd: 'tool' }, { iat: now - 1_000, exp: now + 5_000 }));
      now += 10_000;
    }
    expect(h.deps.nonces.size()).toBeLessThanOrEqual(1);
  });

  it('given the runner throws (refused env), should deny `runner_refused` rather than crash', async () => {
    const h = harness();
    h.spawnRun.mockRejectedValueOnce(new Error('exec-runner: refusing'));
    const result = await h.dispatcher.handle(execFrame());
    expect(result).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'runner_refused' } });
    expect(h.audits[0]?.verdict).toMatch(/^deny:runner_refused/);
  });

  it('ping → signed-free pong carrying the daemon clock', async () => {
    const h = harness();
    expect(await h.dispatcher.handle({ type: 'ping', ts: 1 })).toEqual({ kind: 'reply', frame: { type: 'pong', ts: NOW } });
  });

  it('pty_input / pty_resize / pty_kill on a daemon WITHOUT terminals are dropped and audited, never executed', async () => {
    const h = harness();
    expect(await h.dispatcher.handle({ type: 'pty_input', sessionId: 's', seq: 0, dataB64: '', mac: 'AAAA' })).toEqual({ kind: 'dropped', reason: 'unsupported_frame' });
    expect(h.audits[0]?.verdict).toBe('dropped:unsupported_frame');
  });

  describe('ask mode', () => {
    function askHarness(answer: boolean | (() => boolean), overrides: Partial<DispatcherDeps> = {}) {
      const ask: AskPrompter & { calls: number; inputs: AskInput[] } = {
        calls: 0,
        inputs: [],
        ask: async (input) => {
          ask.calls += 1;
          ask.inputs.push(input);
          const approved = typeof answer === 'function' ? answer() : answer;
          return approved ? { approved: true, scope: '30d' } : { approved: false };
        },
      };
      return { ...harness({ policy: () => ASK_POLICY, ask, ...overrides }), ask };
    }

    it('R4: given an op not pre-approved, should prompt; a declined prompt denies `declined`, audits `ask:declined`, and nothing runs', async () => {
      const h = askHarness(false);
      expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'declined' } });
      expect(h.ask.calls).toBe(1);
      expect(h.audits[0]?.verdict).toBe('ask:declined');
      expect(h.spawnRun).not.toHaveBeenCalled();
    });

    it('R4: given an approved prompt, should run the SAME normalized request and audit allow', async () => {
      const h = askHarness(true);
      expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'exec_result', exitCode: 0 } });
      expect(h.spawnRun).toHaveBeenCalledTimes(1);
      expect(h.audits[0]?.verdict).toBe('allow:approved:30d');
    });

    it('added-1: verifyGrant is called EXACTLY once per grant even when the owner approves — the held Grant is reused, never re-verified', async () => {
      const gates = { verifyGrant: vi.fn(verifyGrant), decideExecution: vi.fn(decideExecution) };
      const h = askHarness(true, { gates });
      await h.dispatcher.handle(execFrame());
      expect(gates.verifyGrant).toHaveBeenCalledTimes(1);
      expect(gates.decideExecution).toHaveBeenCalledTimes(2);
      const second = gates.decideExecution.mock.calls[1]![0];
      expect(second.localApproval).toEqual({ grantId: 'grant_1', approvedAt: NOW, request: gates.decideExecution.mock.results[0]!.value.request });
      expect(second.grant).toBe(gates.decideExecution.mock.calls[0]![0].grant);
    });

    it('added-2: given the owner approves after grant.exp, should deny `approval_expired` (audited, answered as typed grant_denied) — approvedAt comes from the daemon clock', async () => {
      let now = NOW;
      const h = askHarness(() => { now = NOW + 31_000; return true; }, { now: () => now });
      expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'approval_expired' } });
      expect(h.audits[0]?.verdict).toBe('deny:approval_expired');
      expect(h.spawnRun).not.toHaveBeenCalled();
    });

    it('added-5: given the filesystem drifts between ask and approval (a root-internal link retargeted), should deny `approval_mismatch` and execute nothing', async () => {
      const probe = fakeProbe();
      const h = askHarness(() => { probe.existing[ROOT] = `${ROOT}-elsewhere`; probe.existing[`${ROOT}-elsewhere`] = `${ROOT}-elsewhere`; return true; }, { probe });
      expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'approval_mismatch' } });
      expect(h.audits[0]?.verdict).toBe('deny:approval_mismatch');
      expect(h.spawnRun).not.toHaveBeenCalled();
    });

    it('added-5: the normalized request handed to the prompt is frozen — it cannot be mutated while the owner reads it', async () => {
      let seen: NormalizedRequest | null = null;
      const ask: AskPrompter = { ask: async (input) => { seen = input.request; return { approved: false }; } };
      const h = harness({ policy: () => ASK_POLICY, ask });
      await h.dispatcher.handle(execFrame());
      expect(Object.isFrozen(seen)).toBe(true);
      expect(Object.isFrozen((seen as unknown as NormalizedRequest).env)).toBe(true);
    });

    it('given an ask verdict with NO prompter available (headless), should deny `ask_unavailable` rather than run or hang', async () => {
      const h = harness({ policy: () => ASK_POLICY, ask: null });
      expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'ask_unavailable' } });
    });
  });

  describe('GA wave 2 · leaf 1 — durable approvals keyed (envId, userId, op, subject), never the session', () => {
    const BIN: Record<string, string> = { tool: '/usr/bin/tool', rm: '/bin/rm' };
    function durableHarness(answer: boolean | (() => boolean), scope: 'once' | 'session' | '30d' | 'until_revoked' = '30d', overrides: Partial<DispatcherDeps> = {}) {
      const fs = { content: null as string | null };
      const writes: string[] = [];
      const approvals = createApprovalsStore({
        path: '/home/me/.pagespace/env-approvals.json',
        uid: 501,
        open: () => (fs.content === null ? null : { uid: 501, mode: 0o100600, content: fs.content }),
        write: async (_p, content) => {
          writes.push(content);
          fs.content = content;
        },
        now: () => NOW,
      });
      const ask: AskPrompter & { calls: number; inputs: AskInput[] } = {
        calls: 0,
        inputs: [],
        ask: async (input) => {
          ask.calls += 1;
          ask.inputs.push(input);
          const approved = typeof answer === 'function' ? answer() : answer;
          return approved ? { approved: true, scope } : { approved: false };
        },
      };
      const ids = { approvalId: () => 'ap_1' };
      return { ...harness({ policy: () => ASK_POLICY, ask, approvals, resolveArgv0: (name) => BIN[name] ?? null, ids, ...overrides }), ask, approvals, fs, writes };
    }
    const fromSession = (session: string, extra: Partial<Extract<GrantFrame, { type: 'grant_exec' }>> = {}) =>
      signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' }, ...extra }, { principal: { ...PRINCIPAL, sessionId: session, conversationId: `conv_${session}` } });

    it('given an approval of `tool a` (30d), a later `tool b` from a NEW session and conversation runs with NO prompt, audited allow:approval:<id>', async () => {
      const h = durableHarness(true);
      expect(await h.dispatcher.handle(fromSession('s1'))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
      expect(h.ask.calls).toBe(1);
      expect(h.writes).toHaveLength(1);
      expect(JSON.parse(h.writes[0]!)).toEqual({ version: 1, approvals: [{ approvalId: 'ap_1', envId: ENV_ID, userId: 'u1', op: 'exec', subject: 'exec:/usr/bin/tool', scope: '30d', createdAt: NOW, expiresAt: NOW + 30 * 24 * 3600 * 1000 }] });
      expect(await h.dispatcher.handle(fromSession('s2', { args: ['b'] }))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
      expect(h.ask.calls).toBe(1);
      expect(h.audits[1]?.verdict).toBe('allow:approval:ap_1');
      expect(h.spawnRun).toHaveBeenCalledTimes(2);
    });

    it('given an approval of `tool`, a later `rm` prompts again (subject differs) and a declined prompt runs nothing', async () => {
      const h = durableHarness(() => h.ask.calls === 1);
      await h.dispatcher.handle(fromSession('s1'));
      expect(await h.dispatcher.handle(fromSession('s1', { cmd: 'rm', args: ['-rf', 'x'] }))).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'declined' } });
      expect(h.ask.calls).toBe(2);
      expect(h.spawnRun).toHaveBeenCalledTimes(1);
    });

    it('given the prompt is answered with scope once, nothing is remembered: the same command from the same session prompts again', async () => {
      const h = durableHarness(true, 'once');
      await h.dispatcher.handle(fromSession('s1'));
      await h.dispatcher.handle(fromSession('s1'));
      expect(h.ask.calls).toBe(2);
      expect(h.writes).toHaveLength(0);
      expect(h.approvals.entries()).toEqual([]);
    });

    it('given scope session, the approval is remembered in this process only — nothing written', async () => {
      const h = durableHarness(true, 'session');
      await h.dispatcher.handle(fromSession('s1'));
      await h.dispatcher.handle(fromSession('s2'));
      expect(h.ask.calls).toBe(1);
      expect(h.writes).toHaveLength(0);
    });

    it('LEN-4/LEN-25: given a request whose programs cannot be pinned down (`sh -c` through xargs), an approval remembers it by its EXACT command line in that folder with that environment — the identical request runs again with no prompt; another folder, another environment or one byte different asks', async () => {
      // The owner approves the FIRST question and declines every later one.
      let questions = 0;
      const h = durableHarness(() => ++questions === 1);
      const frame = (script = 'xargs tool', over: Partial<Extract<GrantFrame, { type: 'grant_exec' }>> = {}) => fromSession('s1', { cmd: 'sh', args: ['-c', script], ...over });
      // `sh` resolves, so the request is well formed; no program can be keyed on.
      const withSh = { ...h, dispatcher: createDispatcher({ ...h.deps, resolveArgv0: (name) => ({ ...BIN, sh: '/bin/sh' })[name] ?? null }) };
      expect(await withSh.dispatcher.handle(frame())).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
      expect(h.ask.inputs[0]?.subjects).toMatchObject([expect.stringMatching(/^exact:[0-9a-f]{64}$/)]);
      expect(JSON.parse(h.writes[0]!)).toMatchObject({ approvals: [expect.objectContaining({ op: 'exec', subject: expect.stringMatching(/^exact:/) })] });
      // The identical command line, same folder, same environment, from a new chat: no prompt.
      expect(await withSh.dispatcher.handle(fromSession('s2', { cmd: 'sh', args: ['-c', 'xargs tool'] }))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
      expect(h.ask.calls).toBe(1);
      // The same line from another folder: a different subject, so it asks (and is declined).
      expect(await withSh.dispatcher.handle(frame('xargs tool', { cwd: `${ROOT}/file` }))).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'declined' } });
      expect(h.ask.calls).toBe(2);
      expect(h.ask.inputs[1]?.subjects?.[0]).not.toBe(h.ask.inputs[0]?.subjects?.[0]);
      // The same line with another environment asks.
      expect(await withSh.dispatcher.handle(frame('xargs tool', { env: { CI: '2' } }))).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'declined' } });
      expect(h.ask.calls).toBe(3);
      // One byte different: a different command line, so it asks.
      expect(await withSh.dispatcher.handle(frame('xargs tool2'))).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'declined' } });
      expect(h.ask.calls).toBe(4);
      expect(JSON.parse(h.writes[0]!)).toMatchObject({ approvals: [expect.objectContaining({ subject: h.ask.inputs[0]?.subjects?.[0] })] });
    });

    it('LEN-25: an indirect command (substitution) is never remembered — approving it once asks again the next time', async () => {
      const h = durableHarness(true);
      const withSh = { ...h, dispatcher: createDispatcher({ ...h.deps, resolveArgv0: (name) => ({ ...BIN, sh: '/bin/sh' })[name] ?? null }) };
      const frame = () => fromSession('s1', { cmd: 'sh', args: ['-c', 'eval "$(cat cmd.txt)"'] });
      expect(await withSh.dispatcher.handle(frame())).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
      expect(h.ask.inputs[0]?.subjects ?? null).toBeNull();
      expect(await withSh.dispatcher.handle(frame())).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
      expect(h.ask.calls).toBe(2);
      expect(h.writes).toHaveLength(0);
    });

    it('given a durable approval in the FILE from an earlier daemon run, a fresh daemon runs the covered command with no prompt (a new chat does not re-prompt)', async () => {
      const h = durableHarness(false);
      h.fs.content = JSON.stringify({ version: 1, approvals: [{ approvalId: 'old', envId: ENV_ID, userId: 'u1', op: 'exec', subject: 'exec:/usr/bin/tool', scope: 'until_revoked', createdAt: 1, expiresAt: null }] });
      expect(await h.dispatcher.handle(fromSession('s9'))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
      expect(h.ask.calls).toBe(0);
    });

    it('given an approval for ANOTHER user or another env in the file, should still prompt (all four key parts)', async () => {
      const h = durableHarness(false);
      h.fs.content = JSON.stringify({ version: 1, approvals: [
        { approvalId: 'o1', envId: ENV_ID, userId: 'u2', op: 'exec', subject: 'exec:/usr/bin/tool', scope: 'until_revoked', createdAt: 1, expiresAt: null },
        { approvalId: 'o2', envId: 'env_other', userId: 'u1', op: 'exec', subject: 'exec:/usr/bin/tool', scope: 'until_revoked', createdAt: 1, expiresAt: null },
      ] });
      expect(await h.dispatcher.handle(fromSession('s9'))).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'declined' } });
      expect(h.ask.calls).toBe(1);
    });

    it('given a file the daemon does not trust (writable by others), no approval in it counts', async () => {
      const h = durableHarness(false, '30d', {});
      const store = createApprovalsStore({ path: '/p', uid: 501, open: () => ({ uid: 501, mode: 0o100666, content: JSON.stringify({ version: 1, approvals: [{ approvalId: 'old', envId: ENV_ID, userId: 'u1', op: 'exec', subject: 'exec:/usr/bin/tool', scope: 'until_revoked', createdAt: 1, expiresAt: null }] }) }), write: async () => undefined, now: () => NOW });
      const d = createDispatcher({ ...h.deps, approvals: store });
      expect(await d.handle(fromSession('s9'))).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'declined' } });
    });

    it('an approval is written ONLY after the byte-compare allowed the request: a drift between prompt and answer (approval_mismatch) remembers nothing', async () => {
      const probe = fakeProbe();
      const h = durableHarness(() => { probe.existing[ROOT] = `${ROOT}-elsewhere`; probe.existing[`${ROOT}-elsewhere`] = `${ROOT}-elsewhere`; return true; }, '30d', { probe });
      expect(await h.dispatcher.handle(fromSession('s1'))).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'approval_mismatch' } });
      expect(h.writes).toHaveLength(0);
      expect(h.approvals.entries()).toEqual([]);
    });

    it('a policy that PRE-APPROVES the op never consults approvals and audits plain allow', async () => {
      const h = durableHarness(false, '30d', { policy: () => POLICY });
      expect(await h.dispatcher.handle(fromSession('s1'))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
      expect(h.audits[0]?.verdict).toBe('allow');
    });
  });

  describe('GA wave 2 · leaf 4 — the challenge store: an ask with no terminal freezes the request and answers ask_pending:<id>', () => {
    const BIN: Record<string, string> = { tool: '/usr/bin/tool', rm: '/bin/rm' };
    function chatHarness(overrides: Partial<DispatcherDeps> = {}) {
      let n = 0;
      const challenges = createChallengeStore({ newId: () => `ch_${++n}` });
      return { ...harness({ policy: () => ASK_POLICY, ask: null, challenges, resolveArgv0: (name) => BIN[name] ?? null, ...overrides }), challenges };
    }

    it('given an ask verdict and no prompter, should freeze the NORMALISED request under a challenge whose TTL is the grant exp, answer a SIGNED grant_denied ask_pending:<id> carrying it verbatim, audit ask:pending:<id>, and run nothing', async () => {
      const h = chatHarness();
      const frame = execFrame({ env: { CI: '1', LD_PRELOAD: '/evil.so' }, timeoutMs: 999_999 });
      const result = await h.dispatcher.handle(frame);
      expect(result).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', grantId: 'grant_1', reason: 'ask_pending:ch_1' } });
      const denied = (result as { frame: Extract<Frame, { type: 'grant_denied' }> }).frame;
      expect(denied.pending).toEqual({ challengeId: 'ch_1', expiresAt: NOW + 30_000, request: { op: 'exec', cmd: 'tool', args: ['a'], cwd: ROOT, paths: [], env: { CI: '1' }, timeoutMs: 10_000, maxBytes: 4096, clamped: true }, coverage: 'program' });
      expect(verified(denied)).toMatchObject({ ok: true });
      expect(h.audits[0]).toMatchObject({ grantId: 'grant_1', verdict: 'ask:pending:ch_1', argsHash: expect.any(String) });
      expect(h.spawnRun).not.toHaveBeenCalled();
      expect(h.challenges.size()).toBe(1);
      expect(h.challenges.peek('ch_1', NOW)).toMatchObject({ request: denied.pending!.request, subjects: ['exec:/usr/bin/tool'], exp: NOW + 30_000 });
    });

    it('given a second ask for the same subject while one is pending, should answer the SAME id and not grow the store', async () => {
      const h = chatHarness();
      await h.dispatcher.handle(execFrame());
      expect(await h.dispatcher.handle(execFrame({ args: ['b'] }))).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_1' } });
      expect(h.challenges.size()).toBe(1);
      expect(await h.dispatcher.handle(execFrame({ cmd: 'rm' }))).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_2' } });
      expect(h.challenges.size()).toBe(2);
    });

    it('given a prompter AND preferChat, should go to the chat and never prompt the terminal', async () => {
      const ask: AskPrompter & { calls: number } = { calls: 0, ask: async () => { ask.calls += 1; return { approved: true, scope: '30d' }; } };
      const h = chatHarness({ ask, preferChat: true });
      expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_1' } });
      expect(ask.calls).toBe(0);
    });

    it('given a prompter and no preference, should prompt the terminal and not touch the store', async () => {
      const ask: AskPrompter = { ask: async () => ({ approved: false }) };
      const h = chatHarness({ ask });
      expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { reason: 'declined' } });
      expect(h.challenges.size()).toBe(0);
    });

    it('given the store is full, should deny ask_unavailable (audited as such) rather than evict a pending question', async () => {
      const challenges = createChallengeStore({ newId: () => 'ch_x', max: 1 });
      const h = chatHarness({ challenges });
      await h.dispatcher.handle(execFrame());
      expect(await h.dispatcher.handle(execFrame({ cmd: 'rm' }))).toMatchObject({ kind: 'reply', frame: { reason: 'ask_unavailable' } });
      expect(h.audits[1]?.verdict).toBe('deny:ask_unavailable:challenges_full');
    });

    it('given a durable approval covering the subject, should run without freezing anything', async () => {
      const approvals = createApprovalsStore({ path: '/p', uid: 501, open: () => ({ uid: 501, mode: 0o100600, content: JSON.stringify({ version: 1, approvals: [{ approvalId: 'old', envId: ENV_ID, userId: 'u1', op: 'exec', subject: 'exec:/usr/bin/tool', scope: 'until_revoked', createdAt: 1, expiresAt: null }] }) }), write: async () => undefined, now: () => NOW });
      const h = chatHarness({ approvals });
      expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
      expect(h.challenges.size()).toBe(0);
    });

    it('given no prompter and no challenge store, should deny ask_unavailable (unchanged)', async () => {
      const h = harness({ policy: () => ASK_POLICY, ask: null });
      expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { reason: 'ask_unavailable' } });
    });
  });

  describe('GA wave 2 · leaf 7 — the click: the daemon byte-compares the re-issued request against the one it froze; only a match writes the approval and runs', () => {
    const BIN: Record<string, string> = { tool: '/usr/bin/tool', rm: '/bin/rm' };
    const INTENT: ApprovalIntent = { challengeId: 'ch_1', scope: '30d', expiresAt: NOW + 30_000 };
    function clickHarness(overrides: Partial<DispatcherDeps> = {}) {
      let n = 0;
      const challenges = createChallengeStore({ newId: () => `ch_${++n}` });
      const fs = { content: null as string | null };
      const writes: string[] = [];
      const approvals = createApprovalsStore({ path: '/p', uid: 501, open: () => (fs.content === null ? null : { uid: 501, mode: 0o100600, content: fs.content }), write: async (_p, c) => { writes.push(c); fs.content = c; }, now: () => NOW });
      return { ...harness({ policy: () => ASK_POLICY, ask: null, challenges, approvals, resolveArgv0: (name) => BIN[name] ?? null, ...overrides }), challenges, writes };
    }
    /** The click (LEN-1): the SAME unsigned frame, a fresh grant, and the server-signed intent — the decision and the scope, nothing else. */
    const click = (
      extra: Partial<Extract<GrantFrame, { type: 'grant_exec' }>> = {},
      intent: Partial<ApprovalIntent> = {},
      principal = PRINCIPAL,
      grantOverrides: Partial<Grant> = {},
    ) =>
      signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' }, ...extra }, { approvalIntent: { ...INTENT, ...intent }, principal: { ...principal, sessionId: 'later', conversationId: 'later' }, ...grantOverrides });

    it('given a click whose re-issued request is BYTE-IDENTICAL to the frozen one, should run it, audit allow:click:<id>:<scope>, remember the approval under the challenge id, and spend the challenge', async () => {
      const h = clickHarness();
      expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_1' } });
      const result = await h.dispatcher.handle(click());
      expect(result).toMatchObject({ kind: 'reply', frame: { type: 'exec_result', exitCode: 0 } });
      expect(h.spawnRun).toHaveBeenCalledTimes(1);
      expect(h.spawnRun.mock.calls[0]![0]).toMatchObject({ cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' } });
      expect(h.audits[1]).toMatchObject({ grantId: 'grant_2', verdict: 'allow:click:ch_1:30d' });
      expect(JSON.parse(h.writes[0]!)).toMatchObject({ approvals: [expect.objectContaining({ approvalId: 'ch_1', subject: 'exec:/usr/bin/tool', scope: '30d', userId: 'u1' })] });
      expect(h.challenges.size()).toBe(0);
      // And a third request for the same program from a new chat is now covered: no challenge, no click.
      expect(await h.dispatcher.handle(execFrame({ args: ['zzz'] }))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
    });

    it('LEN-29: a click the machine asked about and STORED answers remembered:true, signed — the server may mirror it', async () => {
      const h = clickHarness();
      await h.dispatcher.handle(execFrame());
      const result = await h.dispatcher.handle(click());
      expect(result).toMatchObject({ kind: 'reply', frame: { type: 'exec_result', remembered: true } });
      expect(verified((result as { frame: Frame }).frame)).toMatchObject({ ok: true });
    });

    it('LEN-29: a `once` click answers remembered:false — nothing was stored', async () => {
      const h = clickHarness();
      await h.dispatcher.handle(execFrame());
      expect(await h.dispatcher.handle(click({}, { scope: 'once' }))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result', remembered: false } });
      expect(h.writes).toHaveLength(0);
    });

    it('LEN-29: a click the machine let through WITHOUT asking (the level was raised meanwhile) consumes nothing and answers remembered:false', async () => {
      const h = clickHarness({ policy: () => ({ ...ASK_POLICY, mode: 'allowlist', ops: ['fs_read', 'fs_write', 'exec', 'pty_open'] }) });
      const result = await h.dispatcher.handle(click());
      expect(result).toMatchObject({ kind: 'reply', frame: { type: 'exec_result', remembered: false } });
      expect(verified((result as { frame: Frame }).frame)).toMatchObject({ ok: true });
      expect(h.writes).toHaveLength(0);
    });

    it('LEN-29: a grant that is not a click carries no remembered field', async () => {
      const h = harness();
      const result = await h.dispatcher.handle(execFrame());
      expect(result).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
      expect('remembered' in (result as { frame: Frame }).frame).toBe(false);
    });

    it('EXIT CRITERION: a chat click cannot introduce a request the machine did not frame — a click over DIFFERENT bytes is approval_mismatch, executes nothing, remembers nothing, is audited', async () => {
      const h = clickHarness();
      await h.dispatcher.handle(execFrame());
      // Each carries the owner's GENUINE assertion for the pending question — the realistic attack, and the one only the byte-compare catches.
      for (const different of [click({ cmd: 'rm', args: ['-rf', 'x'] }), click({ args: ['b'] }), click({ env: { CI: '2' } }), click({ cwd: `${ROOT}/file` })]) {
        expect(await h.dispatcher.handle(different)).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'approval_mismatch' } });
      }
      expect(h.spawnRun).not.toHaveBeenCalled();
      expect(h.writes).toHaveLength(0);
      expect(h.audits.slice(1).every((a) => a.verdict.startsWith('deny:approval_mismatch'))).toBe(true);
      // The genuine question is still pending: a matching click can still answer it.
      expect(h.challenges.size()).toBe(1);
      expect(await h.dispatcher.handle(click())).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
    });

    it('COMPROMISED SERVER: a server-signed grant carrying an approvalIntent whose challengeId this daemon has NEVER frozen (the server manufacturing a "covered" request out of thin air) ⇒ approval_mismatch, nothing executes, NOTHING is remembered', async () => {
      const h = clickHarness();
      // Nothing pending on the machine at all; the server presents a valid signature, a valid intent, a policy-allowed op.
      expect(h.challenges.size()).toBe(0);
      expect(await h.dispatcher.handle(click({}, { challengeId: 'ch_never' }))).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'approval_mismatch' } });
      expect(h.audits[0]?.verdict).toBe('deny:approval_mismatch:unknown_challenge:ch_never');
      expect(h.spawnRun).not.toHaveBeenCalled();
      expect(h.writes).toHaveLength(0);
      expect(h.deps.approvals!.entries()).toEqual([]);
      // And it stays that way on a retry with a different scope or id: the file is authoritative for allow.
      expect(await h.dispatcher.handle(click({}, { challengeId: 'ch_never_2', scope: 'until_revoked' }))).toMatchObject({ kind: 'reply', frame: { reason: 'approval_mismatch' } });
      expect(h.deps.approvals!.entries()).toEqual([]);
    });

    it('given a click after the intent expiry or after the challenge TTL, should deny approval_expired', async () => {
      const h = clickHarness();
      await h.dispatcher.handle(execFrame());
      expect(await h.dispatcher.handle(click({}, { expiresAt: NOW - 1 }))).toMatchObject({ kind: 'reply', frame: { reason: 'approval_expired' } });
      let now = NOW;
      const late = clickHarness({ now: () => now });
      await late.dispatcher.handle(execFrame());
      now = NOW + 31_000; // past the frozen grant's exp: the challenge is evicted (the click's own grant is fresh)
      expect(await late.dispatcher.handle(click({}, { expiresAt: NOW + 60_000 }, PRINCIPAL, { iat: now - 1000, exp: now + 30_000 }))).toMatchObject({ kind: 'reply', frame: { reason: 'approval_mismatch' } });
      expect(h.spawnRun).not.toHaveBeenCalled();
      expect(late.spawnRun).not.toHaveBeenCalled();
    });

    it('given a click carrying ANOTHER user\'s principal for a challenge frozen for u1, should deny approval_mismatch', async () => {
      const h = clickHarness({ policy: () => ({ ...ASK_POLICY, principals: ['u1', 'u2'] }) });
      await h.dispatcher.handle(execFrame());
      expect(await h.dispatcher.handle(click({}, {}, { ...PRINCIPAL, userId: 'u2' }))).toMatchObject({ kind: 'reply', frame: { reason: 'approval_mismatch' } });
      expect(h.spawnRun).not.toHaveBeenCalled();
    });

    it('given scope once, should run and remember nothing; given until_revoked, should remember with no expiry', async () => {
      const once = clickHarness();
      await once.dispatcher.handle(execFrame());
      expect(await once.dispatcher.handle(click({}, { scope: 'once' }))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
      expect(once.writes).toHaveLength(0);
      const forever = clickHarness();
      await forever.dispatcher.handle(execFrame());
      await forever.dispatcher.handle(click({}, { scope: 'until_revoked' }));
      expect(JSON.parse(forever.writes[0]!)).toMatchObject({ approvals: [expect.objectContaining({ approvalId: 'ch_1', scope: 'until_revoked', expiresAt: null })] });
    });

    /**
     * LEN-1 (ADR 0010) — the click is trusted on the signed-in owner's session.
     * The daemon asks for no proof beyond the server's signature on the intent;
     * what still stops the server's word from being the WHOLE story is
     * unchanged, and the rows above prove it: the challenge lookup, the
     * byte-compare, the expiry and the scope.
     */
    describe('LEN-1 — the click runs on the server-signed decision alone, with no passkey assertion', () => {
      const pend = async (h: ReturnType<typeof clickHarness>) => {
        expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_1' } });
      };

      it('THE CLICK: a machine that pinned NO owner credential accepts a chat approval — the decision and the scope are the whole of it, and nothing is asked of the owner but being signed in', async () => {
        const h = clickHarness();
        await pend(h);
        // A click is just the intent: { challengeId, scope, expiresAt }, signed with the grant.
        const result = await h.dispatcher.handle(click());
        expect(result).toMatchObject({ kind: 'reply', frame: { type: 'exec_result', exitCode: 0 } });
        expect(h.audits.at(-1)).toMatchObject({ verdict: 'allow:click:ch_1:30d' });
      });

      it('nothing on the wire carries owner approval data any more: a click that still carries a passkey assertion is MALFORMED, not trusted and not quietly ignored', async () => {
        const h = clickHarness();
        await pend(h);
        const tampered = click();
        const stale = { ...tampered, grant: { ...tampered.grant, approvalIntent: { ...INTENT, assertion: { credentialId: 'a', authenticatorData: 'b', clientDataJSON: 'c', signature: 'd' } } } } as GrantFrame;
        expect(await h.dispatcher.handle(stale)).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'malformed' } });
        expect(h.spawnRun).not.toHaveBeenCalled();
        expect(h.writes).toHaveLength(0);
        // The genuine question survives: the owner can still answer it with a plain click.
        expect(await h.dispatcher.handle(click())).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
      });

      it('the pending question carries the machine\'s own word for what an approval would cover (LEN-3): programs here', async () => {
        const h = clickHarness();
        const result = await h.dispatcher.handle(execFrame());
        const frame = (result as { frame: Frame }).frame as Extract<Frame, { type: 'grant_denied' }>;
        expect(frame.pending?.coverage).toBe('program');
      });

      it('a terminal is never remembered, so its question says so (coverage never)', async () => {
        const EPH = Buffer.alloc(32, 7).toString('base64');
        const open = vi.fn<PtySessions['open']>();
        const pty: PtySessions = { open, handle: vi.fn(async () => null), killAll: vi.fn(() => 0), liveCount: () => 0 };
        const h = harness({ pty, policy: () => ASK_POLICY, challenges: createChallengeStore({ newId: () => 'ch_pty' }) });
        const result = await h.dispatcher.handle(signedGrant({ type: 'grant_pty_open', cols: 80, rows: 24, ephPub: EPH }));
        expect(result).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_pty', pending: { coverage: 'never' } } });
        expect(open).not.toHaveBeenCalled();
      });
    });

    describe('LEN-3 — the chat scope remembers an answer for ONE conversation', () => {
      function chatScopeHarness() {
        let n = 0;
        const challenges = createChallengeStore({ newId: () => `ch_${++n}` });
        const writes: string[] = [];
        const approvals = createApprovalsStore({ path: '/p', uid: 501, open: () => null, write: async (_p, c) => { writes.push(c); }, now: () => NOW });
        const ask: AskPrompter = { ask: async () => ({ approved: true, scope: 'once' }) };
        return { ...harness({ policy: () => ASK_POLICY, ask, preferChat: true, challenges, approvals, resolveArgv0: (name) => BIN[name] ?? null }), challenges, writes };
      }
      const from = (conversationId: string, session: string) => signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' } }, { principal: { ...PRINCIPAL, sessionId: session, conversationId } });

      it('given scope chat, the approval is held for the conversation that ASKED — the same program from that chat runs with no prompt, from another chat it asks', async () => {
        const h = chatScopeHarness();
        expect(await h.dispatcher.handle(from('chat_1', 's1'))).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_1' } });
        expect(await h.dispatcher.handle(signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' } }, { approvalIntent: { challengeId: 'ch_1', scope: 'chat', expiresAt: NOW + 30_000 }, principal: { ...PRINCIPAL, sessionId: 'later', conversationId: 'later' } }))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
        expect(h.audits.at(-1)).toMatchObject({ verdict: 'allow:click:ch_1:chat' });
        // Same conversation, a later session in it: covered.
        expect(await h.dispatcher.handle(from('chat_1', 's1-again'))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
        // Another conversation: a new question.
        expect(await h.dispatcher.handle(from('chat_2', 's2'))).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_2' } });
      });

      it('a chat-scoped approval lives in the daemon process only — nothing is written, and it is gone when the daemon stops', async () => {
        const h = chatScopeHarness();
        await h.dispatcher.handle(from('chat_1', 's1'));
        await h.dispatcher.handle(signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' } }, { approvalIntent: { challengeId: 'ch_1', scope: 'chat', expiresAt: NOW + 30_000 }, principal: { ...PRINCIPAL, sessionId: 'later', conversationId: 'later' } }));
        expect(h.writes).toHaveLength(0);
        expect(h.deps.approvals!.entries().map((a) => [a.scope, a.conversationId])).toEqual([['chat', 'chat_1']]);
        // A fresh store — a restarted daemon — holds nothing.
        const fresh = createApprovalsStore({ path: '/p', uid: 501, open: () => null, write: async () => undefined, now: () => NOW });
        expect(fresh.entries()).toEqual([]);
      });
    });

    it('a click is only ever a fresh grant: the intent rides the signature (a forged one is bad_signature) and its nonce is spent like any other', async () => {
      const h = clickHarness();
      await h.dispatcher.handle(execFrame());
      const forged = click();
      const tampered = { ...forged, grant: { ...forged.grant, approvalIntent: { ...INTENT, scope: 'until_revoked' } } } as GrantFrame;
      expect(await h.dispatcher.handle(tampered)).toMatchObject({ kind: 'reply', frame: { reason: 'bad_signature' } });
      const genuine = click();
      await h.dispatcher.handle(genuine);
      expect(await h.dispatcher.handle(genuine)).toMatchObject({ kind: 'reply', frame: { reason: 'replayed' } });
      expect(h.spawnRun).toHaveBeenCalledTimes(1);
    });
  });

  describe('GA wave 3 · Stop — a verified `pause` kills what is running, drops every pending challenge, acks signed, and stays connected', () => {
    const PAUSED_AT = NOW + 500;
    const pauseFrame = (over: { pausedAt?: number; issuedAt?: number; keyId?: string; sig?: string } = {}): Frame => {
      const issuedAt = over.issuedAt ?? NOW;
      const pausedAt = over.pausedAt ?? PAUSED_AT;
      return { type: 'pause', issuedAt, pausedAt, sig: over.sig ?? serverSign(encodePauseForSigning({ envId: ENV_ID, enrollmentId: ENROLLMENT_ID, keyId: over.keyId ?? serverKeyId, issuedAt, pausedAt })) };
    };
    function pauseHarness() {
      let n = 0;
      const challenges = createChallengeStore({ newId: () => `ch_${++n}` });
      const killAll = vi.fn(() => 2);
      const approvals = createApprovalsStore({ path: '/p', uid: 501, open: () => null, write: async () => undefined, now: () => NOW });
      const h = harness({ policy: () => ASK_POLICY, ask: null, challenges, approvals, resolveArgv0: (name) => ({ tool: '/usr/bin/tool' })[name] ?? null });
      h.deps.execRunner.killAll = killAll;
      return { ...h, dispatcher: createDispatcher(h.deps), challenges, killAll };
    }

    it('given a pause signed by the pinned server key, should killAll, clear the challenges, audit paused:killed:<n>, and answer a machine-signed pause_result bound to the pause — NOT revoke_verified', async () => {
      const h = pauseHarness();
      expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_1' } });
      expect(h.challenges.size()).toBe(1);
      const result = await h.dispatcher.handle(pauseFrame());
      expect(result).toMatchObject({ kind: 'paused', pausedAt: PAUSED_AT, killed: 2, dropped: 1, frame: { type: 'pause_result', envId: ENV_ID, pausedAt: PAUSED_AT, killed: 2 } });
      expect(h.killAll).toHaveBeenCalledTimes(1);
      expect(h.challenges.size()).toBe(0);
      expect(h.audits.at(-1)).toMatchObject({ grantId: null, op: 'pause', verdict: 'paused:killed:2' });
      const ack = (result as { frame: Frame }).frame;
      expect(verified(ack)).toMatchObject({ ok: true });
      expect(verified({ ...ack, killed: 0 } as Frame)).toEqual({ ok: false, reason: 'bad_signature' });
    });

    it('after a pause, a click naming a challenge frozen BEFORE it runs nothing — refused paused if its grant predates the pause, approval_mismatch if it is newer (the store was cleared); a fresh request after Resume is framed anew (no frame needed to resume)', async () => {
      const h = pauseHarness();
      await h.dispatcher.handle(execFrame());
      await h.dispatcher.handle(pauseFrame());
      const intent = { challengeId: 'ch_1', scope: '30d' as const, expiresAt: NOW + 30_000 };
      const principal = { ...PRINCIPAL, sessionId: 'later', conversationId: 'later' };
      const staleClick = signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' } }, { approvalIntent: intent, principal });
      expect(await h.dispatcher.handle(staleClick)).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'paused' } });
      const newerClick = signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' } }, { approvalIntent: intent, principal, iat: PAUSED_AT + 1, exp: PAUSED_AT + 30_000, nonce: 'n_click2', grantId: 'grant_click2' });
      expect(await h.dispatcher.handle(newerClick)).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'approval_mismatch' } });
      expect(h.spawnRun).not.toHaveBeenCalled();
      // Resume is the server signing again: a request newer than the pause is a NEW question, under a new id.
      expect(await h.dispatcher.handle(execFrame({ args: ['zzz'] }) && signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['zzz'], cwd: ROOT, env: { CI: '1' } }, { iat: PAUSED_AT + 2, exp: PAUSED_AT + 30_000, nonce: 'n_fresh', grantId: 'grant_fresh' }))).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_2' } });
    });

    describe('Codex P1 #3 (review round 1) — the daemon LATCHES paused: a handler that resumes after an await never spawns, and only a newer verified grant clears it', () => {
      function latchHarness(over: { policy?: MachinePolicy; approvals?: ApprovalsStore; challenges?: ChallengeStore; ask?: AskPrompter | null } = {}) {
        const killAll = vi.fn(() => 0);
        const h = harness({ policy: () => over.policy ?? ASK_POLICY, ask: over.ask ?? null, approvals: over.approvals, challenges: over.challenges, resolveArgv0: (name) => ({ tool: '/usr/bin/tool' })[name] ?? null });
        h.deps.execRunner.killAll = killAll;
        return { ...h, dispatcher: createDispatcher(h.deps), killAll };
      }
      const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; };

      it('given a pause lands while a handler awaits the TERMINAL prompt, the approval that arrives afterwards runs NOTHING (deny:paused, audited)', async () => {
        const answer = deferred<{ approved: boolean; scope: 'once' }>();
        const h = latchHarness({ ask: { ask: () => answer.promise } });
        const pending = h.dispatcher.handle(execFrame());
        await Promise.resolve();
        expect(await h.dispatcher.handle(pauseFrame())).toMatchObject({ kind: 'paused' });
        answer.resolve({ approved: true, scope: 'once' });
        expect(await pending).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'paused' } });
        expect(h.spawnRun).not.toHaveBeenCalled();
        expect(h.audits.some((a) => a.verdict === 'deny:paused' && a.grantId === 'grant_1')).toBe(true);
      });

      it('given a pause lands while the CLICK path awaits the approval write, the frozen request runs NOTHING', async () => {
        let n = 0;
        const challenges = createChallengeStore({ newId: () => `ch_${++n}` });
        const write = deferred<void>();
        const approvals = createApprovalsStore({ path: '/p', uid: 501, open: () => null, write: () => write.promise, now: () => NOW });
        const h = latchHarness({ approvals, challenges });
        expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_1' } });
        const click = signedGrant(
          { type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' } },
          { approvalIntent: { challengeId: 'ch_1', scope: '30d', expiresAt: NOW + 30_000 }, principal: { ...PRINCIPAL, sessionId: 'later', conversationId: 'later' } },
        );
        const pending = h.dispatcher.handle(click);
        await Promise.resolve();
        await Promise.resolve();
        expect(await h.dispatcher.handle(pauseFrame())).toMatchObject({ kind: 'paused' });
        write.resolve();
        expect(await pending).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'paused' } });
        expect(h.spawnRun).not.toHaveBeenCalled();
      });

      it('after a pause, an OLDER grant (issuedAt <= pausedAt) is refused paused before anything else; a NEWER verified grant runs — the server signs only when not paused, so that grant IS the resume', async () => {
        const h = latchHarness({ policy: POLICY });
        await h.dispatcher.handle(pauseFrame());
        expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'paused' } });
        expect(h.spawnRun).not.toHaveBeenCalled();
        const newer = signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' } }, { iat: PAUSED_AT + 1, exp: PAUSED_AT + 30_000, nonce: 'n_newer', grantId: 'grant_newer' });
        expect(await h.dispatcher.handle(newer)).toMatchObject({ kind: 'reply', frame: { type: 'exec_result', grantId: 'grant_newer' } });
        expect(h.spawnRun).toHaveBeenCalledTimes(1);
        // Cleared: another grant newer than the pause runs too; one older than it still does not.
        expect(await h.dispatcher.handle(signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['b'], cwd: ROOT, env: { CI: '1' } }, { iat: PAUSED_AT + 2, exp: PAUSED_AT + 30_000, nonce: 'n_newer2', grantId: 'grant_newer2' }))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
        expect(await h.dispatcher.handle(execFrame({ args: ['c'] }))).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'paused' } });
      });
    });

    it.each([
      ['a rogue key', () => pauseFrame({ keyId: 'other-key' })],
      ['an edited pausedAt', () => ({ ...pauseFrame(), pausedAt: PAUSED_AT + 1 })],
      ['a revoke signature riding a pause frame', () => ({ type: 'revoke' as const, issuedAt: NOW, sig: (pauseFrame() as Extract<Frame, { type: 'pause' }>).sig })],
    ])('given %s, should drop it, kill NOTHING, clear NOTHING, and audit the drop', async (_label, make) => {
      const h = pauseHarness();
      await h.dispatcher.handle(execFrame());
      const frame = make() as Frame;
      const result = await h.dispatcher.handle(frame);
      expect(result.kind).toBe('dropped');
      expect(h.killAll).not.toHaveBeenCalled();
      expect(h.challenges.size()).toBe(1);
      expect(h.audits.at(-1)?.verdict).toMatch(/^dropped:(pause|revoke)_bad_signature$/);
    });
  });

  describe('GA wave 2 · leaf 8 — the server revokes ONE approval over the signed revoke frame; the machine file stays authoritative for ALLOW', () => {
    const approvalRevoke = (approvalId: string, issuedAt = NOW, keyId = serverKeyId): Frame => ({ type: 'revoke', approvalId, issuedAt, sig: serverSign(encodeApprovalRevokeForSigning({ envId: ENV_ID, enrollmentId: ENROLLMENT_ID, keyId, issuedAt, approvalId })), reason: 'owner' });
    function revokeHarness() {
      const fs = { content: JSON.stringify({ version: 1, approvals: [
        { approvalId: 'ch_1', envId: ENV_ID, userId: 'u1', op: 'exec', subject: 'exec:/usr/bin/tool', scope: 'until_revoked', createdAt: 1, expiresAt: null },
        { approvalId: 'ch_1', envId: ENV_ID, userId: 'u1', op: 'exec', subject: 'builtin:cd', scope: 'until_revoked', createdAt: 1, expiresAt: null },
        { approvalId: 'ch_2', envId: ENV_ID, userId: 'u1', op: 'exec', subject: 'exec:/bin/rm', scope: 'until_revoked', createdAt: 1, expiresAt: null },
      ] }) as string | null };
      const approvals = createApprovalsStore({ path: '/p', uid: 501, open: () => (fs.content === null ? null : { uid: 501, mode: 0o100600, content: fs.content }), write: async (_p, c) => { fs.content = c; }, now: () => NOW });
      return { ...harness({ policy: () => ASK_POLICY, ask: null, approvals, resolveArgv0: (name) => ({ tool: '/usr/bin/tool', rm: '/bin/rm' })[name] ?? null }), approvals, fs };
    }

    it('given a signed approval revoke, should delete exactly that approval\'s rows, audit approval_revoked:<id>:<n>, and report approval_revoked — NOT revoke_verified: the key and the enrollment stand', async () => {
      const h = revokeHarness();
      const result = await h.dispatcher.handle(approvalRevoke('ch_1'));
      expect(result).toMatchObject({ kind: 'approval_revoked', approvalId: 'ch_1', removed: 2, frame: { type: 'approval_revoke_result', approvalId: 'ch_1', removed: 2 } });
      // Codex P2 on #2583: the ack is machine-signed over {approvalId, removed} — the server may only claim what this machine did.
      const ack = (result as { frame: Frame }).frame;
      expect(verified(ack)).toMatchObject({ ok: true });
      expect(verified({ ...ack, removed: 3 } as Frame)).toEqual({ ok: false, reason: 'bad_signature' });
      expect(h.approvals.entries().map((a) => a.approvalId)).toEqual(['ch_2']);
      expect(h.audits[0]?.verdict).toBe('approval_revoked:ch_1:2');
      // The revoked program now asks again; the untouched one still runs.
      expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'ask_unavailable' } });
      expect(await h.dispatcher.handle(execFrame({ cmd: 'rm' }))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
    });

    it('given an approval revoke for an id the machine does not hold, should report 0 removed and change nothing', async () => {
      const h = revokeHarness();
      expect(await h.dispatcher.handle(approvalRevoke('ch_nope'))).toMatchObject({ kind: 'approval_revoked', approvalId: 'ch_nope', removed: 0, frame: { type: 'approval_revoke_result', removed: 0 } });
      expect(h.approvals.entries()).toHaveLength(3);
    });

    it('given a signed approval revoke whose file rewrite FAILS, should sign NO ack (dropped approval_revoke_write_failed) so the server keeps it owed, and the approval keeps running (Codex P1 on #2590)', async () => {
      const content = JSON.stringify({ version: 1, approvals: [{ approvalId: 'ch_1', envId: ENV_ID, userId: 'u1', op: 'exec', subject: 'exec:/usr/bin/tool', scope: 'until_revoked', createdAt: 1, expiresAt: null }] });
      const approvals = createApprovalsStore({ path: '/p', uid: 501, open: () => ({ uid: 501, mode: 0o100600, content }), write: async () => { throw new Error('ENOSPC'); }, now: () => NOW });
      const h = harness({ policy: () => ASK_POLICY, ask: null, approvals, resolveArgv0: (name) => ({ tool: '/usr/bin/tool' })[name] ?? null });
      expect(await h.dispatcher.handle(approvalRevoke('ch_1'))).toEqual({ kind: 'dropped', reason: 'approval_revoke_write_failed' });
      expect(h.audits[0]?.verdict).toBe('dropped:approval_revoke_write_failed:ch_1');
      expect(approvals.entries().map((a) => a.approvalId)).toEqual(['ch_1']);
    });

    it('given an approval revoke NOT signed by the pinned key, or signed for another id, should drop it and delete nothing', async () => {
      const h = revokeHarness();
      const forged = { ...approvalRevoke('ch_1'), approvalId: 'ch_2' } as Frame;
      expect(await h.dispatcher.handle(forged)).toEqual({ kind: 'dropped', reason: 'revoke_bad_signature' });
      expect(await h.dispatcher.handle(approvalRevoke('ch_1', NOW, 'other-key'))).toEqual({ kind: 'dropped', reason: 'revoke_bad_signature' });
      expect(h.approvals.entries()).toHaveLength(3);
      expect(h.audits.map((a) => a.verdict)).toEqual(['dropped:approval_revoke_bad_signature', 'dropped:approval_revoke_bad_signature']);
    });

    it('given a signed approval revoke with the id STRIPPED, should drop it — it can never become an enrollment revoke (no deleteKey)', async () => {
      const h = revokeHarness();
      const { approvalId: _dropped, ...stripped } = approvalRevoke('ch_1') as Extract<Frame, { type: 'revoke' }>;
      expect(await h.dispatcher.handle(stripped as Frame)).toEqual({ kind: 'dropped', reason: 'revoke_bad_signature' });
    });

    it('THE ASYMMETRY: nothing the server sends can ADD an approval — a revoke frame, a grant, a click for a challenge the machine never froze: the store only grows after the machine\'s own byte-compared approval', async () => {
      const h = revokeHarness();
      await h.dispatcher.handle(approvalRevoke('ch_1')); // tool is no longer covered
      const before = h.approvals.entries().length;
      await h.dispatcher.handle(approvalRevoke('ch_9'));
      await h.dispatcher.handle(execFrame({ cmd: 'rm' }));
      expect(await h.dispatcher.handle(signedGrant({ type: 'grant_exec', cmd: 'tool', cwd: ROOT }, { approvalIntent: { challengeId: 'server_recorded', scope: 'until_revoked', expiresAt: NOW + 30_000 } }))).toMatchObject({ kind: 'reply', frame: { reason: 'approval_mismatch' } });
      expect(h.approvals.entries().length).toBe(before);
      expect(h.spawnRun).toHaveBeenCalledTimes(1); // only rm (covered by ch_2)
    });
  });

  describe('revoke (invariant 8)', () => {
    const revokeFrame = (issuedAt: number, keyId = serverKeyId): Frame => ({ type: 'revoke', issuedAt, sig: serverSign(encodeRevokeForSigning({ envId: ENV_ID, enrollmentId: ENROLLMENT_ID, keyId, issuedAt })), reason: 'deleted' });

    it('given a revoke signed under the pinned server key for THIS enrollment, should report revoke_verified and audit `revoked`', async () => {
      const h = harness();
      expect(await h.dispatcher.handle(revokeFrame(NOW))).toEqual({ kind: 'revoke_verified' });
      expect(h.audits[0]?.verdict).toBe('revoked');
    });

    it('given a revoke bound to a different keyId, or with a bad signature, should DROP it (audited) and stay connected', async () => {
      const h = harness();
      expect(await h.dispatcher.handle(revokeFrame(NOW, 'other-key'))).toEqual({ kind: 'dropped', reason: 'revoke_bad_signature' });
      expect(await h.dispatcher.handle({ type: 'revoke', issuedAt: NOW, sig: 'AAAA' })).toEqual({ kind: 'dropped', reason: 'revoke_bad_signature' });
      expect(h.audits.map((a) => a.verdict)).toEqual(['dropped:revoke_bad_signature', 'dropped:revoke_bad_signature']);
    });
  });

  describe('A7: a pending WRITE carries what the card must say', () => {
    const hookProbe = () => fakeProbe({ [ROOT]: ROOT, [`${ROOT}/.git/hooks/pre-commit`]: `${ROOT}/.git/hooks/pre-commit`, [`${ROOT}/file`]: `${ROOT}/file` });
    // These rows are about what an ASK carries, so they run at Ask me: a sensitive write asks for its usual reason there (LEN-9 kept only the credential folders asking at Full access).
    const chat = (overrides: Partial<DispatcherDeps> = {}) => harness({ probe: hookProbe(), challenges: createChallengeStore({ newId: () => 'ch_1' }), ask: null, initialAccessLevel: 'ask_me', ...overrides });
    const HOOK = Buffer.from('#!/bin/sh\nid').toString('base64');

    it('given a sensitive write reaching the chat, should carry every path with its mode, its byte count and the machine\'s OWN reason — and never the content', async () => {
      const h = chat();
      const result = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [{ path: `${ROOT}/.git/hooks/pre-commit`, contentB64: HOOK, mode: 0o755 }] }));
      expect(result).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'ask_pending:ch_1' } });
      const frame = (result as { frame: Frame }).frame as Extract<Frame, { type: 'grant_denied' }>;
      expect(frame.pending?.request.writeModes).toEqual([0o755]);
      expect(frame.pending?.files).toEqual([{ path: `${ROOT}/.git/hooks/pre-commit`, mode: 0o755, bytes: Buffer.from(HOOK, 'base64').length, reason: 'vcs_metadata' }]);
      expect(h.fsRunner.write).not.toHaveBeenCalled();
      expect(JSON.stringify(frame)).not.toContain(HOOK);
    });

    it('given a mixed write, should carry the ordinary file too, with a null reason — the card shows every path and marks which ones are sensitive', async () => {
      const h = chat({ policy: () => ASK_POLICY });
      const result = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [{ path: `${ROOT}/file`, contentB64: HOOK, mode: 0o600 }, { path: `${ROOT}/.git/hooks/pre-commit`, contentB64: 'aGk=', mode: 0o755 }] }));
      const frame = (result as { frame: Frame }).frame as Extract<Frame, { type: 'grant_denied' }>;
      expect(frame.pending?.files).toEqual([
        { path: `${ROOT}/file`, mode: 0o600, bytes: 12, reason: null },
        { path: `${ROOT}/.git/hooks/pre-commit`, mode: 0o755, bytes: 2, reason: 'vcs_metadata' },
      ]);
    });

    it('given an exec reaching the chat, should carry no files and no modes at all', async () => {
      const h = chat({ policy: () => ASK_POLICY });
      const result = await h.dispatcher.handle(execFrame());
      const frame = (result as { frame: Frame }).frame as Extract<Frame, { type: 'grant_denied' }>;
      expect(frame.pending?.files).toBeUndefined();
      expect(frame.pending?.request.writeModes).toBeUndefined();
    });

    it('THE BYTE-COMPARE, COMPLETE: the click must name the digest of the args the machine froze — a re-issue whose normalised paths and modes match but whose BYTES differ is refused', async () => {
      const challenges = createChallengeStore({ newId: () => 'ch_1' });
      const h = chat({ challenges });
      const file = { path: `${ROOT}/.git/hooks/pre-commit`, contentB64: HOOK, mode: 0o755 };
      await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [file] }));
      const frozen = challenges.peek('ch_1', NOW)!;
      expect(frozen.grant.argsHash).toBe(envBridgeHash(canonicalizeArgs(grantRequestForFrame({ type: 'grant_fs_write', files: [file], grant: {}, sig: '' } as GrantFrame).args)));
      const tampered = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [{ ...file, contentB64: 'aGVsbG8=' }] }, { approvalIntent: { challengeId: 'ch_1', scope: 'once', expiresAt: NOW + 30_000 }, principal: { ...PRINCIPAL, sessionId: 'later' } }));
      expect(tampered).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'approval_mismatch' } });
      expect(h.audits.at(-1)?.verdict).toBe('deny:approval_mismatch:args:ch_1');
      expect(h.fsRunner.write).not.toHaveBeenCalled();
    });

    it('Codex P1: given a mode-less overwrite of an ALREADY executable file, should freeze it for the click and write NOTHING — the runner would not have chmodded, so the file stays a command', async () => {
      const h = chat({ statMode: (path: string) => (path === `${ROOT}/file` ? 0o755 : null) });
      const result = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [{ path: `${ROOT}/file`, contentB64: HOOK }] }));
      expect(result).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'ask_pending:ch_1' } });
      const frame = (result as { frame: Frame }).frame as Extract<Frame, { type: 'grant_denied' }>;
      expect(frame.pending?.files).toEqual([{ path: `${ROOT}/file`, mode: null, bytes: 12, reason: 'executable_bit' }]);
      expect(h.fsRunner.write).not.toHaveBeenCalled();
    });

    it('Codex P1: given the same write over a NON-executable file, should still run headless — no Tier A regression', async () => {
      const h = chat({ policy: () => POLICY, statMode: () => 0o644 });
      const result = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [{ path: `${ROOT}/file`, contentB64: HOOK }] }));
      expect(result).toMatchObject({ kind: 'reply', frame: { type: 'fs_write_result', ok: true } });
      expect(h.fsRunner.write).toHaveBeenCalledTimes(1);
    });

    it('given the owner CLICKS the sensitive write, should run it — escalation is a question, and the answer is honoured with one click and no passkey', async () => {
      const approvals = createApprovalsStore({ path: '/p', uid: 501, open: () => null, write: async () => undefined, now: () => NOW });
      const challenges = createChallengeStore({ newId: () => 'ch_1' });
      const h = chat({ approvals, challenges });
      const file = { path: `${ROOT}/.git/hooks/pre-commit`, contentB64: 'aGk=', mode: 0o755 };
      await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [file] }));
      expect(h.fsRunner.write).not.toHaveBeenCalled();
      // The pending question names the write exactly as it was frozen — `writeModes` included — and what an approval covers: this FILE.
      const frozen = challenges.peek('ch_1', NOW)!;
      expect(pendingRequestForWire(frozen.request).writeModes).toEqual([0o755]);
      const clicked = await h.dispatcher.handle(
        signedGrant({ type: 'grant_fs_write', files: [file] }, { approvalIntent: { challengeId: 'ch_1', scope: 'once', expiresAt: NOW + 30_000 }, principal: { ...PRINCIPAL, sessionId: 'later' } }),
      );
      expect(clicked).toMatchObject({ kind: 'reply', frame: { type: 'fs_write_result', ok: true } });
      expect(h.fsRunner.write).toHaveBeenCalledTimes(1);
    });

    it('NEGATIVE CONTROL: a click over DIFFERENT bytes than the frozen write writes nothing — the byte-compare is what the trust model rests on', async () => {
      const challenges = createChallengeStore({ newId: () => 'ch_1' });
      const h = chat({ challenges });
      const file = { path: `${ROOT}/.git/hooks/pre-commit`, contentB64: 'aGk=', mode: 0o755 };
      await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [file] }));
      const tampered = await h.dispatcher.handle(
        signedGrant({ type: 'grant_fs_write', files: [{ ...file, contentB64: 'aGVsbG8=' }] }, { approvalIntent: { challengeId: 'ch_1', scope: 'once', expiresAt: NOW + 30_000 }, principal: { ...PRINCIPAL, sessionId: 'later' } }),
      );
      expect(tampered).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'approval_mismatch' } });
      expect(h.fsRunner.write).not.toHaveBeenCalled();
      // The genuine question still stands.
      const clicked = await h.dispatcher.handle(
        signedGrant({ type: 'grant_fs_write', files: [file] }, { approvalIntent: { challengeId: 'ch_1', scope: 'once', expiresAt: NOW + 30_000 }, principal: { ...PRINCIPAL, sessionId: 'later' } }),
      );
      expect(clicked).toMatchObject({ kind: 'reply', frame: { type: 'fs_write_result', ok: true } });
    });
  });

});

describe('LEN-8 — the access level arrives as a server-signed update, is applied before the next request, and is reported back signed', () => {
  /** A CLI daemon whose policy pre-approves everything: the level alone then decides. */
  const FULL_POLICY: MachinePolicy = { ...ASK_POLICY, ops: ['fs_read', 'fs_write', 'exec', 'pty_open'] };
  /** Starts at the default like a real daemon: no level until a signed update says otherwise. */
  const atDefault = (overrides: Partial<DispatcherDeps> = {}) => harness({ initialAccessLevel: undefined, policy: () => FULL_POLICY, ...overrides });

  it('starts at Ask me: a command asks even when the policy lists it — never wider than before levels existed', async () => {
    const h = atDefault({ challenges: createChallengeStore({ newId: () => 'ch_1' }) });
    expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'ask_pending:ch_1' } });
    expect(h.spawnRun).not.toHaveBeenCalled();
  });

  it('a signed Full access update is applied at once — the next command runs with no card — and answered with a SIGNED ack naming the level this machine applies', async () => {
    const h = atDefault();
    const result = await h.dispatcher.handle(levelFrame('full_access'));
    expect(result).toMatchObject({ kind: 'access_level', level: 'full_access', effective: 'full_access', applied: true, frame: { type: 'access_level_result', level: 'full_access', effectiveLevel: 'full_access', applied: true } });
    const ack = (result as { frame: Frame }).frame;
    expect(verified(ack)).toMatchObject({ ok: true });
    expect(verified({ ...ack, effectiveLevel: 'ask_me' } as Frame)).toEqual({ ok: false, reason: 'bad_signature' });
    expect(h.audits.at(-1)).toMatchObject({ op: 'access_level', verdict: 'access_level:full_access:effective:full_access' });
    expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
    expect(h.spawnRun).toHaveBeenCalledTimes(1);
  });

  it('LEN-8: a policy file WITHOUT commands in its pre-approved operations keeps commands asking even at Full access — and the ack tells PageSpace so (effective Ask me)', async () => {
    const h = atDefault({ policy: () => ASK_POLICY, challenges: createChallengeStore({ newId: () => 'ch_1' }) });
    expect(await h.dispatcher.handle(levelFrame('full_access'))).toMatchObject({ kind: 'access_level', level: 'full_access', applied: true, effective: 'ask_me', frame: { effectiveLevel: 'ask_me' } });
    expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_1' } });
  });

  it('a signed Files only update refuses commands and terminals (level_denied) while file work still runs', async () => {
    const h = atDefault();
    await h.dispatcher.handle(levelFrame('files_only'));
    expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'level_denied' } });
    expect(await h.dispatcher.handle(signedGrant({ type: 'grant_fs_read', paths: [`${ROOT}/file`] }))).toMatchObject({ kind: 'reply', frame: { type: 'fs_read_result', found: true } });
    expect(h.spawnRun).not.toHaveBeenCalled();
  });

  it.each([
    ['unsigned', levelFrame('full_access', { sig: 'AAAA' })],
    ['signed by another key', levelFrame('full_access', { keyId: 'other-key' })],
    ['with the level edited after signing (Files only widened to Full access)', { ...levelFrame('files_only'), level: 'full_access' as const }],
  ])('NEGATIVE CONTROL: an update that is %s is DROPPED and audited, changes nothing, and nothing is sent back', async (_label, frame) => {
    const h = atDefault({ challenges: createChallengeStore({ newId: () => 'ch_1' }) });
    expect(await h.dispatcher.handle(frame as AccessLevelFrame)).toEqual({ kind: 'dropped', reason: 'access_level_bad_signature' });
    expect(h.audits.at(-1)?.verdict).toBe('dropped:access_level_bad_signature');
    expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_1' } });
  });

  it('a STALE update that would RAISE the level is refused and audited and answered applied: false — a reordered or replayed frame never moves the level up', async () => {
    const h = atDefault();
    await h.dispatcher.handle(levelFrame('files_only', { issuedAt: NOW + 10 }));
    const stale = levelFrame('full_access', { issuedAt: NOW + 5 });
    expect(await h.dispatcher.handle(stale)).toMatchObject({ kind: 'access_level', level: 'files_only', effective: 'files_only', applied: false, frame: { level: 'full_access', effectiveLevel: 'files_only', applied: false } });
    expect(h.audits.at(-1)?.verdict).toMatch('dropped:access_level_stale:full_access:');
    expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied' } });
  });

  it('the level is in force before the first request: a grant that arrives right behind the update is decided under it, before the update is even awaited', async () => {
    const h = atDefault();
    const update = h.dispatcher.handle(levelFrame('full_access'));
    const grant = h.dispatcher.handle(execFrame());
    expect(await update).toMatchObject({ kind: 'access_level', applied: true });
    expect(await grant).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
  });

  it('the level outlives any number of requests on ONE socket — and every NEW socket caps it at the default until the server sends the level again', async () => {
    const h = atDefault();
    await h.dispatcher.handle(levelFrame('full_access'));
    for (let i = 0; i < 5; i += 1) await h.dispatcher.handle(signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'] }));
    expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
    // A new socket. The dispatcher outlives it, but the owner may have LOWERED the level while the
    // machine was away: until the server sends the level on this socket, nothing runs above the default.
    await h.dispatcher.onConnect();
    expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { reason: 'ask_unavailable' } });
    expect(h.audits.at(-2)?.verdict).toMatch(/^access_level:capped_on_connect:ask_me:/);
    // …and the frame on this socket restores whatever the owner actually set.
    await h.dispatcher.handle(levelFrame('full_access'));
    expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
    // A restart of the PROCESS is the one thing that starts at the default again.
    const restarted = atDefault();
    expect(await restarted.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { reason: 'ask_unavailable' } });
  });

  it('a new socket caps the level at the default and NEVER RAISES it: a Files only computer stays Files only', async () => {
    const h = atDefault();
    await h.dispatcher.handle(levelFrame('files_only'));
    await h.dispatcher.onConnect();
    // Files only is below the default: the cap leaves it exactly where it was, and says nothing.
    expect(h.audits.filter((audit) => audit.verdict.startsWith('access_level:capped_on_connect'))).toHaveLength(0);
    expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied' } });
    // And a computer already at the default is left alone too.
    const d = atDefault();
    await d.dispatcher.handle(levelFrame('ask_me'));
    await d.dispatcher.onConnect();
    expect(d.audits.filter((audit) => audit.verdict.startsWith('access_level:capped_on_connect'))).toHaveLength(0);
  });

  it('LEN-8: an update that arrives OUT OF ORDER and LOWERS the level is applied whatever its age — refusing it left the machine above what the owner set', async () => {
    const h = atDefault();
    await h.dispatcher.handle(levelFrame('full_access', { issuedAt: NOW + 20 }));
    // A server replica whose clock is behind the last one's signs the lowering with an older timestamp.
    expect(await h.dispatcher.handle(levelFrame('ask_me', { issuedAt: NOW + 10 }))).toMatchObject({ kind: 'access_level', level: 'ask_me', applied: true });
    expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { reason: 'ask_unavailable' } });
    // The mark did not move back, and after an out-of-order lowering even the frame that was newest
    // may not raise the level: a replay of it is refused as stale.
    expect(await h.dispatcher.handle(levelFrame('full_access', { issuedAt: NOW + 20 }))).toMatchObject({ kind: 'access_level', level: 'ask_me', applied: false });
    expect(h.audits.at(-1)?.verdict).toMatch(/^dropped:access_level_stale:full_access:/);
    expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { reason: 'ask_unavailable' } });
    // A genuinely newer update is applied, in either direction.
    expect(await h.dispatcher.handle(levelFrame('full_access', { issuedAt: NOW + 30 }))).toMatchObject({ kind: 'access_level', level: 'full_access', applied: true });
    expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
  });

  it('LEN-20 review (a): a replayed lowering cannot stick past the socket — a new socket clears the mark, so the server\'s first frame on it always applies', async () => {
    const h = atDefault();
    await h.dispatcher.handle(levelFrame('files_only', { issuedAt: NOW + 10 }));
    await h.dispatcher.handle(levelFrame('ask_me', { issuedAt: NOW + 20 }));
    await h.dispatcher.handle(levelFrame('full_access', { issuedAt: NOW + 30 }));
    // A replay of the old lowering is applied (lowerings always are) and, on this socket, holds.
    expect(await h.dispatcher.handle(levelFrame('files_only', { issuedAt: NOW + 10 }))).toMatchObject({ level: 'files_only', applied: true });
    expect(await h.dispatcher.handle(levelFrame('full_access', { issuedAt: NOW + 30 }))).toMatchObject({ applied: false });
    // The next socket: the server's level is taken as sent — even the same frame, even from a replica whose clock is behind.
    h.dispatcher.onConnect();
    expect(await h.dispatcher.handle(levelFrame('full_access', { issuedAt: NOW + 25 }))).toMatchObject({ kind: 'access_level', level: 'full_access', applied: true });
    expect(await h.dispatcher.handle(execFrame())).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
  });

  it('LEN-20 review (b): the cap a new socket applies is reported as the cap, not as a level PageSpace set', async () => {
    const reports: AccessLevelApplied[] = [];
    const h = atDefault({ onAccessLevel: (applied) => void reports.push(applied) });
    await h.dispatcher.handle(levelFrame('full_access'));
    expect(reports.at(-1)?.cappedOnConnect).toBeUndefined();
    expect(describeAppliedAccessLevel(reports.at(-1)!)).toMatch(/^Access level: Full access \(set in PageSpace\)\./);
    h.dispatcher.onConnect();
    expect(reports.at(-1)).toMatchObject({ level: 'ask_me', cappedOnConnect: true });
    const line = describeAppliedAccessLevel(reports.at(-1)!);
    expect(line).toMatch(/^Access level: Ask me until PageSpace confirms this computer's level\./);
    expect(line).not.toContain('set in PageSpace');
  });

  it('a machine with no usable policy reports that it applies NOTHING, rather than a level it does not run at', async () => {
    const h = atDefault({ policy: () => null });
    expect(await h.dispatcher.handle(levelFrame('full_access'))).toMatchObject({ kind: 'access_level', effective: 'none', frame: { effectiveLevel: null, applied: true } });
  });
});

describe('LEN-20 — a computer lowered to Files only ends every open terminal and takes no further input', () => {
  const FULL_POLICY: MachinePolicy = { ...ASK_POLICY, ops: ['fs_read', 'fs_write', 'exec', 'pty_open'] };
  function ptyHarness(overrides: Partial<DispatcherDeps> = {}) {
    const pty: PtySessions = { open: vi.fn(), handle: vi.fn(async () => null), killAll: vi.fn(() => 2), liveCount: () => 2 };
    return { ...harness({ pty, policy: () => FULL_POLICY, ...overrides }), pty };
  }
  const input = { type: 'pty_input' as const, sessionId: 'pty_1', seq: 0, dataB64: '', mac: 'AAAA' };

  it('given a verified Files only update, should kill every live terminal and audit it', async () => {
    const h = ptyHarness();
    expect(await h.dispatcher.handle(levelFrame('files_only'))).toMatchObject({ kind: 'access_level', level: 'files_only', effective: 'files_only', applied: true });
    expect(h.pty.killAll).toHaveBeenCalledTimes(1);
    expect(h.audits.some((audit) => audit.op === 'access_level' && audit.verdict === 'terminals_ended:files_only:killed:2')).toBe(true);
  });

  it('given Files only applied, should refuse every further pty_input / pty_resize before the session layer, audited', async () => {
    const h = ptyHarness();
    await h.dispatcher.handle(levelFrame('files_only'));
    expect(await h.dispatcher.handle(input)).toEqual({ kind: 'dropped', reason: 'pty_level_denied' });
    expect(await h.dispatcher.handle({ type: 'pty_resize', sessionId: 'pty_1', seq: 1, cols: 80, rows: 24, mac: 'AAAA' })).toEqual({ kind: 'dropped', reason: 'pty_level_denied' });
    expect(h.pty.handle).not.toHaveBeenCalled();
    expect(h.audits.at(-1)).toMatchObject({ op: 'pty_resize', verdict: 'dropped:pty_level_denied:pty_1' });
  });

  it('given a policy file that refuses commands (effective Files only) when a level arrives, should also end terminals', async () => {
    const h = ptyHarness({ policy: () => ({ ...ASK_POLICY, mode: 'allowlist', ops: ['fs_read', 'fs_write'] }) });
    await h.dispatcher.handle(levelFrame('full_access'));
    expect(h.pty.killAll).toHaveBeenCalledTimes(1);
  });

  it('given a level that still allows terminals (Ask me), should leave them running and pass input through', async () => {
    const h = ptyHarness();
    await h.dispatcher.handle(levelFrame('ask_me'));
    expect(h.pty.killAll).not.toHaveBeenCalled();
    expect(await h.dispatcher.handle(input)).toEqual({ kind: 'handled' });
  });

  it('given a stale RAISE refused while at Files only, terminals stay refused', async () => {
    const h = ptyHarness();
    await h.dispatcher.handle(levelFrame('files_only', { issuedAt: NOW + 10 }));
    await h.dispatcher.handle(levelFrame('full_access', { issuedAt: NOW + 5 }));
    expect(await h.dispatcher.handle(input)).toEqual({ kind: 'dropped', reason: 'pty_level_denied' });
  });
});

describe('LEN-20 review — "terminals allowed now" is the level AND the policy\'s own pty_open, not the command summary', () => {
  const EPH = Buffer.alloc(32, 7).toString('base64');
  const ptyGrant = (overrides: Partial<Grant> = {}) => signedGrant({ type: 'grant_pty_open', cols: 80, rows: 24, ephPub: EPH }, overrides);
  const TERMINAL_ONLY: MachinePolicy = { ...POLICY, mode: 'allowlist', ops: ['pty_open'] };
  function ptyHarness(overrides: Partial<DispatcherDeps> = {}) {
    const opened = { ok: true as const, sessionId: 'pty_9', ephPub: Buffer.alloc(32, 9).toString('base64'), start: vi.fn(), abort: vi.fn() };
    const pty: PtySessions = { open: vi.fn<PtySessions['open']>(() => opened), handle: vi.fn(async () => null), killAll: vi.fn(() => 1), liveCount: () => 1 };
    return { ...harness({ pty, ...overrides }), pty };
  }
  const input = { type: 'pty_input' as const, sessionId: 'pty_1', seq: 0, dataB64: '', mac: 'AAAA' };
  const resize = { type: 'pty_resize' as const, sessionId: 'pty_1', seq: 1, cols: 80, rows: 24, mac: 'AAAA' };
  const kill = { type: 'pty_kill' as const, sessionId: 'pty_1', seq: 2, mac: 'AAAA' };

  it('given a terminal-only allowlist at Full access, a level update keeps the terminal and its input, resize and close pass through', async () => {
    const h = ptyHarness({ policy: () => TERMINAL_ONLY });
    expect(await h.dispatcher.handle(ptyGrant())).toMatchObject({ kind: 'reply', frame: { type: 'pty_opened' } });
    await h.dispatcher.handle(levelFrame('full_access'));
    expect(h.pty.killAll).not.toHaveBeenCalled();
    expect(await h.dispatcher.handle(input)).toEqual({ kind: 'handled' });
    expect(await h.dispatcher.handle(resize)).toEqual({ kind: 'handled' });
    expect(await h.dispatcher.handle(kill)).toEqual({ kind: 'handled' });
  });

  it('given a terminal-only allowlist lowered to Files only, terminals end and input is refused', async () => {
    const h = ptyHarness({ policy: () => TERMINAL_ONLY });
    await h.dispatcher.handle(levelFrame('files_only'));
    expect(h.pty.killAll).toHaveBeenCalledTimes(1);
    expect(await h.dispatcher.handle(input)).toEqual({ kind: 'dropped', reason: 'pty_level_denied' });
  });

  it('given a deny-all policy, terminal input and resize stay refused', async () => {
    const h = ptyHarness({ policy: () => ({ ...POLICY, mode: 'deny' }) });
    expect(await h.dispatcher.handle(input)).toEqual({ kind: 'dropped', reason: 'pty_level_denied' });
    expect(await h.dispatcher.handle(resize)).toEqual({ kind: 'dropped', reason: 'pty_level_denied' });
    expect(h.pty.handle).not.toHaveBeenCalled();
  });

  it('given the policy locks out (no policy) while a terminal is open, a close still reaches the session layer and ends it', async () => {
    let policy: MachinePolicy | null = TERMINAL_ONLY;
    const h = ptyHarness({ policy: () => policy });
    expect(await h.dispatcher.handle(ptyGrant())).toMatchObject({ kind: 'reply', frame: { type: 'pty_opened' } });
    policy = null;
    expect(await h.dispatcher.handle(kill)).toEqual({ kind: 'handled' });
    expect(h.pty.handle).toHaveBeenCalledWith(kill);
  });

  it('given the policy disables terminals while one is open, the next input is refused AND ends every open terminal, audited', async () => {
    let policy: MachinePolicy | null = TERMINAL_ONLY;
    const h = ptyHarness({ policy: () => policy });
    policy = null;
    expect(await h.dispatcher.handle(input)).toEqual({ kind: 'dropped', reason: 'pty_level_denied' });
    expect(h.pty.killAll).toHaveBeenCalledTimes(1);
    expect(h.pty.handle).not.toHaveBeenCalled();
    expect(h.audits.some((audit) => audit.verdict === 'terminals_ended:policy:killed:1')).toBe(true);
  });

  it('given the owner lowers to Files only while a terminal waits for the prompt, an approval opens nothing (level_denied)', async () => {
    let h: ReturnType<typeof ptyHarness> | null = null;
    const ask: AskPrompter = {
      ask: async () => {
        await h!.dispatcher.handle(levelFrame('files_only'));
        return { approved: true, scope: 'once' };
      },
    };
    h = ptyHarness({ policy: () => ASK_POLICY, ask, initialAccessLevel: 'ask_me' });
    expect(await h.dispatcher.handle(ptyGrant())).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'level_denied' } });
    expect(h.pty.open).not.toHaveBeenCalled();
  });

  it('given the owner lowers to Files only while a clicked terminal is being decided, the click opens nothing (level_denied)', async () => {
    let h: ReturnType<typeof ptyHarness> | null = null;
    let n = 0;
    const challenges = createChallengeStore({ newId: () => `ch_${++n}` });
    // The lowering lands between the click's byte-compare and the open: the level is applied
    // synchronously by `handle`, so the compare itself still ran at the level it arrived under.
    const gates = {
      verifyGrant,
      decideExecution: vi.fn((input: Parameters<typeof decideExecution>[0]) => {
        const verdict = decideExecution(input);
        if (input.localApproval !== undefined) void h!.dispatcher.handle(levelFrame('files_only'));
        return verdict;
      }),
    };
    h = ptyHarness({ policy: () => ASK_POLICY, ask: null, challenges, gates, initialAccessLevel: 'ask_me' });
    expect(await h.dispatcher.handle(ptyGrant())).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_1' } });
    const clicked = ptyGrant({ approvalIntent: { challengeId: 'ch_1', scope: 'once', expiresAt: NOW + 30_000 }, principal: { ...PRINCIPAL, sessionId: 'later', conversationId: 'later' } });
    expect(await h.dispatcher.handle(clicked)).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'level_denied' } });
    expect(h.pty.open).not.toHaveBeenCalled();
  });
});

describe('LEN-9 — the always-ask seatbelt at Full access, on the daemon', () => {
  const FULL_POLICY: MachinePolicy = { ...ASK_POLICY, ops: ['fs_read', 'fs_write', 'exec', 'pty_open'] };
  const HOME_ROOTS = [ROOT, HOME];
  const homeProbe = () => fakeProbe({ [ROOT]: ROOT, [HOME]: HOME, [`${HOME}/.ssh`]: `${HOME}/.ssh`, [`${HOME}/.ssh/authorized_keys`]: `${HOME}/.ssh/authorized_keys`, [`${ROOT}/build`]: `${ROOT}/build`, [`${ROOT}/.git`]: `${ROOT}/.git`, [`${ROOT}/.git/hooks`]: `${ROOT}/.git/hooks`, [`${ROOT}/.git/hooks/pre-commit`]: `${ROOT}/.git/hooks/pre-commit` });
  const seatbelt = (overrides: Partial<DispatcherDeps> = {}) => harness({ policy: () => ({ ...FULL_POLICY, roots: HOME_ROOTS }), probe: homeProbe(), challenges: createChallengeStore({ newId: () => 'ch_1' }), ...overrides });
  const pendingOf = (result: unknown) => ((result as { frame: Extract<Frame, { type: 'grant_denied' }> }).frame).pending;

  it('at Full access a command the daemon recognizes as deleting the home folder ASKS instead of running — and the question says why, and that it can never be remembered', async () => {
    const h = seatbelt();
    const result = await h.dispatcher.handle(execFrame({ cmd: 'rm', args: ['-rf', '~'] }));
    expect(result).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'ask_pending:ch_1' } });
    expect(pendingOf(result)).toMatchObject({ alwaysAsk: 'delete_home', coverage: 'never' });
    expect(h.spawnRun).not.toHaveBeenCalled();
    expect(h.audits.at(-1)?.verdict).toBe('ask:pending:ch_1');
  });

  it('and the top of the disk, inside the shell script agents actually send, with a wrapper in front', async () => {
    const h = seatbelt();
    expect(pendingOf(await h.dispatcher.handle(execFrame({ cmd: 'sh', args: ['-c', 'cd /tmp && sudo rm -rf /'] })))).toMatchObject({ alwaysAsk: 'delete_root', coverage: 'never' });
    expect(h.spawnRun).not.toHaveBeenCalled();
  });

  it('a CONTROL such as deleting a build folder inside the project does not trigger it: at Full access it runs with no card', async () => {
    const h = seatbelt();
    expect(await h.dispatcher.handle(execFrame({ cmd: 'rm', args: ['-rf', 'build'] }))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
    expect(h.deps.challenges?.size()).toBe(0);
  });

  it('the owner\'s click on a seatbelt question runs it ONCE and remembers nothing — whatever scope the click names — so the next such command asks again', async () => {
    const approvals = createApprovalsStore({ path: '/p', uid: 501, open: () => null, write: async () => undefined, now: () => NOW });
    let n = 0;
    const challenges = createChallengeStore({ newId: () => `ch_${++n}` });
    const h = seatbelt({ approvals, challenges });
    const rmHome = () => execFrame({ cmd: 'rm', args: ['-rf', '~'] });
    await h.dispatcher.handle(rmHome());
    const clicked = await h.dispatcher.handle(signedGrant({ type: 'grant_exec', cmd: 'rm', args: ['-rf', '~'], cwd: ROOT, env: { CI: '1' } }, { approvalIntent: { challengeId: 'ch_1', scope: 'until_revoked', expiresAt: NOW + 30_000 }, principal: { ...PRINCIPAL, sessionId: 'later' } }));
    expect(clicked).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
    expect(approvals.entries()).toEqual([]);
    expect(await h.dispatcher.handle(rmHome())).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_2' } });
    expect(h.spawnRun).toHaveBeenCalledTimes(1);
  });

  it('in every level a write into a credential folder such as ~/.ssh asks — Full access included — and the question names the file and the machine\'s reason', async () => {
    const h = seatbelt();
    const result = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [{ path: '.ssh/authorized_keys', contentB64: 'aGk=' }] }, { principal: { ...PRINCIPAL, userId: 'u1' } }));
    // A relative path resolves against the FIRST root; give the request the home folder as its cwd instead.
    const home = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [{ path: `${HOME}/.ssh/authorized_keys`, contentB64: 'aGk=' }] }));
    expect(result).toMatchObject({ kind: 'reply', frame: { type: 'fs_write_result', ok: true } });
    expect(home).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'ask_pending:ch_1' } });
    // `coverage: never` — like a list command, it carries no subject, so no scope can remember it.
    expect(pendingOf(home)).toMatchObject({ coverage: 'never', files: [{ path: `${HOME}/.ssh/authorized_keys`, reason: 'credential_folder' }] });
    expect(h.fsRunner.write).toHaveBeenCalledTimes(1);
  });

  it('and no scope the owner picks can remember it: a click that says "until revoked" writes nothing to the approvals file, and the same file asks again', async () => {
    const writes: string[] = [];
    const h = seatbelt({ approvals: createApprovalsStore({ path: '/p', uid: 501, open: () => null, write: async (_path, contents) => { writes.push(contents); }, now: () => NOW }) });
    const file = { path: `${HOME}/.ssh/authorized_keys`, contentB64: 'aGk=' };
    expect(pendingOf(await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [file] })))).toMatchObject({ coverage: 'never' });
    const clicked = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [file] }, { approvalIntent: { challengeId: 'ch_1', scope: 'until_revoked', expiresAt: NOW + 30_000 } }));
    expect(clicked).toMatchObject({ kind: 'reply', frame: { type: 'fs_write_result', ok: true } });
    expect(writes).toEqual([]);
    // The same file, again: the question is back.
    expect(await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [file] }))).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'ask_pending:ch_1' } });
  });

  it('at Full access no OTHER write asks: a git hook, a shell startup file and an executable all run headless', async () => {
    const h = seatbelt();
    for (const file of [`${ROOT}/.git/hooks/pre-commit`, `${HOME}/.zshrc`, `${ROOT}/build/tool`]) {
      expect(await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [{ path: file, contentB64: 'aGk=', mode: 0o755 }] })), file).toMatchObject({ kind: 'reply', frame: { type: 'fs_write_result', ok: true } });
    }
    expect(h.deps.challenges?.size()).toBe(0);
  });

  it('at Ask me the sensitive-write escalation is unchanged: a git hook asks for its usual reason', async () => {
    const h = seatbelt({ initialAccessLevel: 'ask_me' });
    const result = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_write', files: [{ path: `${ROOT}/.git/hooks/pre-commit`, contentB64: 'aGk=', mode: 0o755 }] }));
    expect(pendingOf(result)).toMatchObject({ coverage: 'file', files: [{ reason: 'vcs_metadata' }] });
  });

  it('is not decided without a home directory: nothing is guessed, and only the top of the disk is still recognized', async () => {
    const h = seatbelt({ homedir: undefined });
    expect(await h.dispatcher.handle(execFrame({ cmd: 'rm', args: ['-rf', '~'] }))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
    expect(pendingOf(await h.dispatcher.handle(execFrame({ cmd: 'rm', args: ['-rf', '/'] })))).toMatchObject({ alwaysAsk: 'delete_root' });
  });

  it('the TERMINAL prompt says why a seatbelt command was escalated, in the machine\'s own words (LEN-1: the prompt itself is otherwise unchanged)', async () => {
    const asked: AskInput[] = [];
    const ask: AskPrompter = { ask: async (input) => { asked.push(input); return { approved: false }; } };
    const h = seatbelt({ ask });
    await h.dispatcher.handle(execFrame({ cmd: 'rm', args: ['-rf', '~'] }));
    expect(asked[0]?.alwaysAsk).toBe('delete_home');
    expect(asked[0]?.subjects).toBeNull();
    expect(renderAskPrompt(asked[0]!)).toContain('this command looks like it deletes your home folder');
  });
});

describe('LEN-14 — the server-signed approvalRequired mark holds one agent\'s request for a click on a Full access computer', () => {
  const FULL_POLICY: MachinePolicy = { ...ASK_POLICY, ops: ['fs_read', 'fs_write', 'exec', 'pty_open'] };
  const marked = () => harness({ policy: () => FULL_POLICY, challenges: createChallengeStore({ newId: () => 'ch_1' }), approvals: createApprovalsStore({ path: '/p', uid: 501, open: () => null, write: async () => undefined, now: () => NOW }) });
  const EPH = Buffer.alloc(32, 7).toString('base64');

  it('a marked command asks at Full access although the policy pre-approves it — the machine skips its pre-approved shortcut', async () => {
    const h = marked();
    expect(await h.dispatcher.handle(signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' } }, { approvalRequired: true }))).toMatchObject({ kind: 'reply', frame: { type: 'grant_denied', reason: 'ask_pending:ch_1' } });
    expect(h.spawnRun).not.toHaveBeenCalled();
  });

  it('a marked terminal is held for a click at Full access too', async () => {
    const open = vi.fn<PtySessions['open']>();
    const h = marked();
    (h.deps as { pty?: PtySessions }).pty = { open, handle: vi.fn(async () => null), killAll: vi.fn(() => 0), liveCount: () => 0 };
    h.dispatcher = createDispatcher({ ...h.deps, pty: (h.deps as { pty?: PtySessions }).pty });
    expect(await h.dispatcher.handle(signedGrant({ type: 'grant_pty_open', cols: 80, rows: 24, ephPub: EPH }, { op: 'pty_open', approvalRequired: true }))).toMatchObject({ kind: 'reply', frame: { reason: 'ask_pending:ch_1' } });
  });

  it('NEGATIVE CONTROL: an UNSIGNED or ALTERED mark is refused by the machine — added after signing it is bad_signature, and anything but `true` is malformed', async () => {
    const h = marked();
    const signed = signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' } });
    expect(await h.dispatcher.handle({ ...signed, grant: { ...signed.grant, approvalRequired: true } } as GrantFrame)).toMatchObject({ kind: 'reply', frame: { reason: 'bad_signature' } });
    expect(await h.dispatcher.handle(signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' } }, { approvalRequired: false as never }))).toMatchObject({ kind: 'reply', frame: { reason: 'malformed' } });
    expect(h.deps.challenges?.size()).toBe(0);
  });

  it('another agent\'s UNMARKED request on the same computer runs without asking at Full access', async () => {
    const h = marked();
    expect(await h.dispatcher.handle(signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' } }))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
  });

  it('the mark is read on EVERY call: a remembered answer covers a later marked request, and the server not marking the next one is all it takes to stop asking', async () => {
    const h = marked();
    await h.dispatcher.handle(signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' } }, { approvalRequired: true }));
    // The re-issue is the same agent's request, so the server marks it too: it goes through the click branch, and is remembered for this chat.
    const clicked = await h.dispatcher.handle(signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' } }, { approvalRequired: true, approvalIntent: { challengeId: 'ch_1', scope: 'chat', expiresAt: NOW + 30_000 }, principal: { ...PRINCIPAL, sessionId: 'later' } }));
    expect(clicked).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
    expect(h.audits.at(-1)).toMatchObject({ verdict: 'allow:click:ch_1:chat' });
    expect(await h.dispatcher.handle(signedGrant({ type: 'grant_exec', cmd: 'tool', args: ['a'], cwd: ROOT, env: { CI: '1' } }, { approvalRequired: true }))).toMatchObject({ kind: 'reply', frame: { type: 'exec_result' } });
    expect(h.spawnRun).toHaveBeenCalledTimes(2);
  });
});

describe('dispatcher on Windows (F): wire paths into bridge form BEFORE the core, after the signature', () => {
  const WIN_ROOT = '/c/Users/me/proj';
  const WIN_POLICY: MachinePolicy = { ...POLICY, roots: [WIN_ROOT] };
  const winProbe = () => fakeProbe({ [WIN_ROOT]: WIN_ROOT, [`${WIN_ROOT}/src`]: `${WIN_ROOT}/src`, [`${WIN_ROOT}/src/a.ts`]: `${WIN_ROOT}/src/a.ts` });
  const winHarness = () => harness({ policy: () => WIN_POLICY, probe: winProbe(), toBridgePath: platformPaths('win32').toBridge });

  it('a NATIVE cwd and a relative backslash path confine against the bridge-form root and reach the runner in bridge form', async () => {
    const h = winHarness();
    await h.dispatcher.handle(execFrame({ cwd: 'C:\\Users\\me\\proj\\src' }));
    expect(h.spawnRun.mock.calls[0]![0].cwd).toBe(`${WIN_ROOT}/src`);
    const read = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_read', paths: ['src\\a.ts'] }));
    expect(read).toMatchObject({ frame: { type: 'fs_read_result', found: true } });
    expect(vi.mocked(h.fsRunner.read).mock.calls[0]![0].paths).toEqual([`${WIN_ROOT}/src/a.ts`]);
  });

  it('Windows names are case-insensitive: a path spelled in another case than the declared root still confines (no false refusal) — CodeRabbit on #3057', async () => {
    const h = winHarness();
    await h.dispatcher.handle(execFrame({ cwd: 'c:\\users\\ME\\PROJ\\src' }));
    expect(h.spawnRun.mock.calls[0]![0].cwd).toBe(`${WIN_ROOT}/src`);
    const read = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_read', paths: ['C:/USERS/me/proj/src/a.ts'] }));
    expect(read).toMatchObject({ frame: { type: 'fs_read_result', found: true } });
  });

  it('case folding respects the root BOUNDARY: a sibling directory sharing the root as a prefix is still outside', async () => {
    const h = winHarness();
    const result = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_read', paths: ['C:\\Users\\me\\PROJ2\\a.ts'] }));
    expect(result).toMatchObject({ frame: { type: 'grant_denied', reason: 'path_denied' } });
    expect(h.fsRunner.read).not.toHaveBeenCalled();
  });

  it('a backslash `..` is SEEN by the core and refused (path_denied) — the runner is never reached', async () => {
    const h = winHarness();
    const result = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_read', paths: ['src\\..\\..\\secret'] }));
    expect(result).toMatchObject({ frame: { type: 'grant_denied', reason: 'path_denied' } });
    expect(h.fsRunner.read).not.toHaveBeenCalled();
  });

  it.each([['an alternate data stream', 'src\\a.ts:hidden'], ['a UNC path', '\\\\server\\share\\a.ts'], ['a trailing dot', 'src\\a.ts.'], ['a device', 'C:\\Users\\me\\proj\\NUL']])('%s is refused path_denied, never run', async (_why, path) => {
    const h = winHarness();
    const result = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_read', paths: [path] }));
    expect(result).toMatchObject({ frame: { type: 'grant_denied', reason: 'path_denied' } });
    expect(h.fsRunner.read).not.toHaveBeenCalled();
  });

  it('an untranslatable path is denied at its FIXED place in the deny order: a policy refusal still wins (no_policy, not path_denied)', async () => {
    const h = harness({ policy: () => null, probe: winProbe(), toBridgePath: platformPaths('win32').toBridge });
    const result = await h.dispatcher.handle(signedGrant({ type: 'grant_fs_read', paths: ['\\\\server\\share\\a.ts'] }));
    expect(result).toMatchObject({ frame: { type: 'grant_denied', reason: 'no_policy' } });
  });

  it('an untranslatable cwd is cwd_denied', async () => {
    const h = winHarness();
    const result = await h.dispatcher.handle(execFrame({ cwd: 'C:proj' }));
    expect(result).toMatchObject({ frame: { type: 'grant_denied', reason: 'cwd_denied' } });
    expect(h.spawnRun).not.toHaveBeenCalled();
  });
});
