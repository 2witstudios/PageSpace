import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash, generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import { encodeFrame, decodeFrame, type Frame } from '@pagespace/lib/env-bridge/frame-codec';
import { encodeAccessLevelForSigning, encodeRevokeForSigning, verifyHello, verifyMachineResult } from '@pagespace/lib/env-bridge/machine-signatures';
import { canonicalizeArgs, decodeBase64, encodeGrant, type Grant } from '@pagespace/lib/env-bridge/grant';
import { grantRequestForFrame, type GrantFrame } from '@pagespace/lib/env-bridge/grant-args';
import { createEnvConnectHandler, PID_HEARTBEAT_MS, pidFilePath, STOP_POLL_MS, stopFilePath, type EnvConnectHandlerDeps, type PidRecord } from '../env/connect.js';
import { bridgeSocketUrl } from '../../env-bridge/secure-host.js';
import { generateMachineKeypair, signWithMachineKey } from '../../env-bridge/keypair.js';
import { ed25519Verify, envBridgeHash } from '../../env-bridge/crypto.js';
import type { BridgeSocket } from '../../env-bridge/ws-client.js';
import type { ExecRunner } from '../../env-bridge/exec-runner.js';
import { machineProfileName, type HostCredential, type MachineHostCredential } from '../../credentials/serialize.js';
import type { CredentialStore } from '../../credentials/store.js';
import type { HandlerContext } from '../../handler-context.js';

/**
 * Wait until a pid file holds a COMPLETE pid, not merely until it exists.
 *
 * `/bin/sh -c 'echo $$ > file'` CREATES the file and writes to it as two
 * separate steps, so there is a window where `existsSync` is already true and
 * the contents are still `''`. Reading in that window yields `Number('') === 0`,
 * the assertion fails as a bare `false !== true`, and the run reads like a Stop
 * bug in the daemon rather than the test losing a race with the shell.
 *
 * Test-only: nothing in the daemon changes. The deadline is the same 5s the
 * caller used; what changes is WHAT is waited for.
 *
 * Limit, stated rather than papered over: this closes the CREATE-then-WRITE
 * window, not a torn write. A prefix of a pid (`4` of `4242`) parses as a
 * positive integer and would be accepted. `echo $$ > file` emits the whole
 * line in one write, so that window does not exist at this call site; if a
 * caller ever writes a pid in pieces, this helper is not the guard for it.
 */
async function readPidWhenComplete(
  pidFile: string,
  fs: { existsSync: (p: string) => boolean; readFileSync: (p: string, e: 'utf8') => string },
  deadlineMs = 5_000,
): Promise<number> {
  const deadline = Date.now() + deadlineMs;
  let last = '<file never appeared>';
  while (Date.now() < deadline) {
    if (fs.existsSync(pidFile)) {
      last = fs.readFileSync(pidFile, 'utf8');
      const pid = Number(last.trim());
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  // Name what was actually read: an empty string and a missing file are
  // different failures, and the bare `false` this replaces distinguished
  // neither.
  throw new Error(
    `pid file ${pidFile} never held a positive integer within ${deadlineMs}ms; last content read: ${JSON.stringify(last)}`,
  );
}
import { parseArgv } from '../../argv/parse.js';
import { EXIT_RUNTIME_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR } from '../../exit-codes.js';

const HOST = 'https://pagespace.test';
const NOW = Date.parse('2026-09-06T10:00:00.000Z');
const HOME = '/home/me';
const UID = 501;

const serverPair = generateKeyPairSync('ed25519');
const serverPublicKeyB64 = serverPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const serverKeyId = createHash('sha256').update(decodeBase64(serverPublicKeyB64)!).digest('hex').slice(0, 16);
const machine = generateMachineKeypair();

/** The machine credential: the machine key and the pinned server key, and nothing about the owner (LEN-2). */
const CREDENTIAL: MachineHostCredential = { kind: 'machine', privateKey: machine.privateKey, enrollmentId: 'enr_1', envId: 'env_1', serverPublicKey: serverPublicKeyB64, serverKeyId, scopes: [], createdAt: '2026-09-05T09:00:00.000Z' };
const POLICY = JSON.stringify({ mode: 'allowlist', principals: ['u1'], ops: ['exec'], roots: ['/home/me/proj'], envAllowlist: [] });

class FakeSocket extends EventEmitter implements BridgeSocket {
  bufferedAmount = 0;
  readonly sent: string[] = [];
  readyState = 0;
  closed: { code?: number; reason?: string } | null = null;
  constructor(readonly url: string, readonly headers: Record<string, string>) {
    super();
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
    this.readyState = 3;
  }
  terminate() {
    this.readyState = 3;
  }
  ping() {}
  open() {
    this.readyState = 1;
    this.emit('open');
  }
  receive(frame: Frame) {
    this.emit('message', encodeFrame(frame));
  }
}

function sink() {
  const lines: string[] = [];
  return { lines, write: (chunk: string) => void lines.push(chunk), text: () => lines.join('') };
}

function fakeStore(initial: HostCredential | null = CREDENTIAL): CredentialStore & { entries: Map<string, HostCredential> } {
  const entries = new Map<string, HostCredential>();
  if (initial) entries.set(`${HOST} ${machineProfileName('enr_1')}`, initial);
  const key = (host: string, profile = 'default') => `${host} ${profile}`;
  return {
    entries,
    get: async (host, profile) => entries.get(key(host, profile)) ?? null,
    set: async (host, credential, profile) => void entries.set(key(host, profile), credential),
    delete: async (host, profile) => void entries.delete(key(host, profile)),
    list: async () => [],
  };
}

function ctx(isTTY: boolean, env: Record<string, string> = {}) {
  const out = sink();
  const err = sink();
  return { ctx: { stdout: out, stderr: err, env: { PAGESPACE_API_URL: HOST, ...env }, isTTY } as unknown as HandlerContext, out, err };
}

/** What `run.ts` hands a handler: the parsed intent with the two-segment route path stripped from `args`. */
function intent(argv: string[]) {
  const parsed = parseArgv(argv);
  if (parsed.kind !== 'command') throw new Error(parsed.message);
  return { ...parsed, args: parsed.args.slice(2) };
}

/** Scripted token round trip: GET challenge, POST redeem — for as many connects as needed. */
function tokenFetch() {
  let n = 0;
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/api/env-bridge/token') && (!init || init.method === undefined)) {
      return new Response(JSON.stringify({ nonce: 'nonce', expiresAt: new Date(NOW + 60_000).toISOString() }), { status: 200 });
    }
    if (u.includes('/api/env-bridge/token') && init?.method === 'POST') {
      n += 1;
      return new Response(JSON.stringify({ token: `tok_${n}`, expiresInMs: 600_000, envId: 'env_1' }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  return fetch as unknown as typeof globalThis.fetch;
}

function harness(overrides: Partial<EnvConnectHandlerDeps> & { policy?: string | null; policyStat?: { uid: number; mode: number } | null } = {}) {
  const { policy = POLICY, policyStat = { uid: UID, mode: 0o100600 }, ...rest } = overrides;
  const sockets: FakeSocket[] = [];
  const pidWrites: Array<{ path: string; record: PidRecord }> = [];
  const pidRemoves: string[] = [];
  const auditLines: string[] = [];
  const approvalWrites: Array<{ path: string; content: string }> = [];
  const signals: Array<(signal: string) => void> = [];
  const exit = vi.fn<(code: number) => void>();
  const execRunner: ExecRunner & { killed: number } = { killed: 0, run: async () => ({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false, timedOut: false }), killAll() { this.killed += 1; return 0; }, liveCount: () => 0 };
  const store = fakeStore();
  const deps: EnvConnectHandlerDeps = {
    createCredentialStore: () => store,
    fetch: tokenFetch(),
    sign: signWithMachineKey,
    now: () => NOW,
    homedir: HOME,
    uid: UID,
    pid: 4242,
    argv0: 'pagespace',
    platform: 'darwin',
    openPolicy: (path) => {
      if (path.endsWith('env-approvals.json')) return null;
      if (policyStat === null || policy === null) return null;
      return { uid: policyStat.uid, mode: policyStat.mode, identity: { dev: 1n, ino: 7n }, content: policy };
    },
    appendAuditLine: async (_path, line) => void auditLines.push(line),
    pidFile: { write: async (path, record) => void pidWrites.push({ path, record }), remove: async (path) => void pidRemoves.push(path) },
    stopFile: { read: async () => null, remove: async () => undefined },
    probe: { realpath: (path) => (path === '/home/me/proj' ? path : null), isSymlink: () => false },
    statMode: () => null,
    createExecRunner: () => execRunner,
    createFsRunner: () => ({ read: async () => ({ kind: 'read', found: false }), write: async () => ({ kind: 'write', ok: true }) }),
    // No native PTY in the harness by default: the daemon advertises pty:false (the M2 tests below supply one).
    createPtyRunner: async () => null,
    createSocket: (url, headers) => { const s = new FakeSocket(url, headers); sockets.push(s); return s; },
    confirm: async () => false,
    writeApprovals: async (path, content) => void approvalWrites.push({ path, content }),
    approvalId: () => 'ap_test',
    challengeId: () => 'ch_test',
    onSignal: (handler) => void signals.push(handler),
    daemonEpoch: 'ep_test',
    exit,
    ...rest,
  };
  return { deps, store, sockets, pidWrites, pidRemoves, auditLines, approvalWrites, signals, exit, execRunner, handler: createEnvConnectHandler(deps), socket: () => sockets[sockets.length - 1]! };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

describe('pagespace env connect <enrollmentId>', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('given no enrollmentId, should exit 2 with usage', async () => {
    const h = harness();
    const c = ctx(true);
    expect(await h.handler(c.ctx, intent(['env', 'connect']))).toBe(EXIT_USAGE_ERROR);
    expect(c.err.text()).toMatch(/Usage/);
  });

  it('given no (or a pending) machine credential, should exit 1 pointing at env enroll and never connect', async () => {
    const h = harness({ createCredentialStore: () => fakeStore({ ...CREDENTIAL, serverKeyId: 'pending' }) });
    const c = ctx(true);
    expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_RUNTIME_ERROR);
    expect(c.err.text()).toMatch(/env enroll/);
    expect(h.sockets).toHaveLength(0);
  });

  describe('F (Windows): the daemon runs on win32', () => {
    const WIN_HOME = 'C:\\Users\\me';
    const WIN_POLICY = JSON.stringify({ mode: 'allowlist', principals: ['u1'], ops: ['exec'], roots: ['C:\\Users\\me\\proj'], envAllowlist: [] });
    function winHarness(stop: { pending: { startedAt: number } | null; removed: string[] }) {
      return harness({
        platform: 'win32',
        homedir: WIN_HOME,
        realpathNative: (path) => path,
        fileIdentityOf: () => ({ dev: 1n, ino: 7n }),
        policy: WIN_POLICY,
        // A Windows stat: uid 0, mode 0666 — the POSIX checks would refuse it; the profile rule trusts it.
        policyStat: { uid: 0, mode: 0o100666 },
        probe: { realpath: (path) => (path === '/c/Users/me/proj' ? path : null), isSymlink: () => false },
        stopFile: {
          read: async () => stop.pending,
          remove: async (path) => {
            stop.removed.push(path);
            stop.pending = null;
          },
        },
      });
    }

    it('starts, trusts a policy inside the profile despite its uid/mode, translates its native root, and connects', async () => {
      const stop = { pending: null, removed: [] as string[] };
      const h = winHarness(stop);
      const c = ctx(false);
      expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
      expect(c.err.text()).toMatch(/roots \/c\/Users\/me\/proj/);
      // No Git for Windows on this (test) machine: said at startup, not at the first failed command.
      expect(c.err.text()).toMatch(/Warning: No POSIX shell found: install Git for Windows/);
      expect(c.err.text()).not.toMatch(/ignored|deny-all/);
      await flush();
      expect(h.sockets).toHaveLength(1);
      // A stop request left for an earlier daemon is cleared at start.
      expect(stop.removed).toEqual([stopFilePath(WIN_HOME, 'enr_1')]);
      h.signals[0]!('SIGINT');
      await flush();
    });

    it('uses the Windows Desktop enrollment policy and reads only approvals from disk', async () => {
      const root = `${WIN_HOME}\\project`;
      const policyContent = JSON.stringify({ mode: 'ask', principals: ['u1'], ops: ['fs_read'], roots: [root], envAllowlist: [] });
      const openPolicy = vi.fn(() => null);
      const h = harness({
        platform: 'win32',
        homedir: WIN_HOME,
        openPolicy,
        desktop: {
          policyContent,
          isApprovedRootAvailable: () => true,
          onStatus: () => undefined,
        },
      });
      const c = ctx(false);
      expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
      expect(openPolicy).toHaveBeenCalledOnce();
      expect(openPolicy).toHaveBeenCalledWith(expect.stringContaining('env-approvals.json'));
      expect(c.err.text()).toContain('roots /c/Users/me/project');
      await flush();
      expect(h.sockets).toHaveLength(1);
      expect(h.pidWrites).toHaveLength(0);
      h.signals[0]!('Desktop shutdown');
      await flush();
    });

    it('LEN-7: the Desktop worker audits NO policy warnings and prints none — its policy is synthesized, and its owner has no file to edit the warnings would point at', async () => {
      const root = `${WIN_HOME}\\project`;
      // The worker's real shape: ops carries exec and pty_open, which would fire the exec and pty warnings
      // at every Desktop connect, at every level, with advice about a file the owner does not have.
      const policyContent = JSON.stringify({ mode: 'ask', principals: ['u1'], ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], roots: [root], envAllowlist: [] });
      const h = harness({
        platform: 'win32',
        homedir: WIN_HOME,
        openPolicy: vi.fn(() => null),
        desktop: { policyContent, isApprovedRootAvailable: () => true, onStatus: () => undefined },
      });
      const c = ctx(false);
      expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
      await flush();
      expect(h.auditLines.filter((line) => line.includes('"verdict":"policy_warning:'))).toEqual([]);
      expect(c.err.text()).not.toContain('exec is in ops');
      expect(c.err.text()).not.toContain('pty_open is in ops');
      h.signals[0]!('Desktop shutdown');
      await flush();
    });

    it('review: a Desktop owner whose approved folder is their home still gets root_is_home, printed and audited — only the two ops warnings are skipped', async () => {
      const policyContent = JSON.stringify({ mode: 'ask', principals: ['u1'], ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], roots: [WIN_HOME], envAllowlist: [] });
      const h = harness({
        platform: 'win32',
        homedir: WIN_HOME,
        openPolicy: vi.fn(() => null),
        desktop: { policyContent, isApprovedRootAvailable: () => true, onStatus: () => undefined },
      });
      const c = ctx(false);
      expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
      await flush();
      expect(c.err.text()).toMatch(/covers your whole home directory/);
      expect(h.auditLines.filter((line) => line.includes('"verdict":"policy_warning:'))).toEqual([expect.stringContaining('"verdict":"policy_warning:root_is_home"')]);
      expect(c.err.text()).not.toContain('exec is in ops');
      expect(c.err.text()).not.toContain('pty_open is in ops');
      h.signals[0]!('Desktop shutdown');
      await flush();
    });

    it('env disconnect\'s stop request (naming THIS daemon\'s startedAt) shuts it down the ordinary way: socket closed, children killed, pid file removed, exit 0', async () => {
      const stop = { pending: null as { startedAt: number } | null, removed: [] as string[] };
      const h = winHarness(stop);
      const c = ctx(false);
      await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']));
      await flush();
      h.socket().open();
      stop.pending = { startedAt: NOW };
      await vi.advanceTimersByTimeAsync(STOP_POLL_MS);
      await flush();
      expect(h.socket().closed).toEqual({ code: 1000, reason: 'disconnect' });
      expect(h.execRunner.killed).toBe(1);
      expect(h.pidRemoves).toEqual([pidFilePath(WIN_HOME, 'enr_1')]);
      expect(h.exit).toHaveBeenCalledWith(EXIT_SUCCESS);
    });

    it('the stale stop request is cleared BEFORE the pid record is published, so a disconnect that reads the new record cannot have its request deleted (CodeRabbit on #3057)', async () => {
      const order: string[] = [];
      const stop = { pending: null as { startedAt: number } | null, removed: [] as string[] };
      const inner = winHarness(stop);
      const h = harness({
        ...inner.deps,
        stopFile: { read: async () => null, remove: async () => void order.push('stop-removed') },
        pidFile: { write: async () => void order.push('pid-written'), remove: async () => undefined },
      });
      const c = ctx(false);
      await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']));
      await flush();
      expect(order.slice(0, 2)).toEqual(['stop-removed', 'pid-written']);
      inner.signals[0]!('SIGINT');
      await flush();
    });

    it('a stop request naming ANOTHER startedAt (an earlier daemon\'s) is removed and ignored', async () => {
      const stop = { pending: null as { startedAt: number } | null, removed: [] as string[] };
      const h = winHarness(stop);
      const c = ctx(false);
      await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']));
      await flush();
      stop.pending = { startedAt: NOW - 60_000 };
      await vi.advanceTimersByTimeAsync(STOP_POLL_MS);
      await flush();
      expect(stop.removed).toHaveLength(2);
      expect(h.exit).not.toHaveBeenCalled();
      h.signals[0]!('SIGINT');
      await flush();
    });

    it('a policy OUTSIDE the profile is refused (outside_profile): the daemon starts and denies everything', async () => {
      const h = harness({ platform: 'win32', homedir: WIN_HOME, realpathNative: (path) => path, policy: WIN_POLICY, policyStat: { uid: 0, mode: 0o100666 } });
      const c = ctx(false, { PAGESPACE_ENV_POLICY: 'D:\\shared\\env-policy.json' });
      expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
      expect(c.err.text()).toMatch(/outside your user profile/);
      await flush();
      h.signals[0]!('SIGINT');
      await flush();
    });
  });

  it('on macOS/Linux there is no POSIX-shell warning', async () => {
    const h = harness();
    const c = ctx(false);
    await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']));
    expect(c.err.text()).not.toMatch(/No POSIX shell/);
    await flush();
    h.signals[0]!('SIGINT');
    await flush();
  });

  it('B (CWE-319): a plaintext non-loopback host is refused before any credential or socket work', async () => {
    const h = harness();
    const c = ctx(true);
    expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1', '--host', 'http://pagespace.ai']))).toBe(EXIT_RUNTIME_ERROR);
    expect(c.err.text()).toMatch(/https/);
    expect(h.sockets).toHaveLength(0);
  });

  it('R5 (GA wave 2): given policy mode "ask" without a TTY, should START and say asks will wait for a click in the chat; a non-pre-approved grant is answered ask_pending:<id> with the frozen request, nothing runs', async () => {
    const h = harness({ policy: JSON.stringify({ mode: 'ask', principals: ['u1'], ops: [], roots: ['/home/me/proj'], envAllowlist: [] }) });
    const c = ctx(false);
    expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
    expect(c.err.text()).toMatch(/wait for your click in the PageSpace chat/);
    await flush();
    h.socket().open();
    await flush();
    h.socket().receive({ type: 'ping', ts: 1 });
    await flush();
    const unsigned = { type: 'grant_exec' as const, cmd: '/usr/bin/true', args: [], cwd: '/home/me/proj', env: {} };
    const request = grantRequestForFrame({ ...unsigned, grant: {}, sig: '' } as GrantFrame);
    const grant: Grant = { grantId: 'g_chat', envId: 'env_1', principal: { userId: 'u1', sessionId: 's', conversationId: 'c' }, op: 'exec', argsHash: envBridgeHash(canonicalizeArgs(request.args)), iat: NOW - 1000, exp: NOW + 30_000, nonce: 'n_chat' };
    h.socket().receive({ ...unsigned, grant: { ...grant, principal: { ...grant.principal } }, sig: Buffer.from(nodeSign(null, encodeGrant(grant), serverPair.privateKey)).toString('base64') } as unknown as Frame);
    await flush();
    const replies = h.socket().sent.map((raw) => decodeFrame(raw, { maxFrameBytes: 1 << 20 })).filter((d) => d.ok && d.frame.type === 'grant_denied');
    expect(replies).toHaveLength(1);
    expect((replies[0] as { frame: Extract<Frame, { type: 'grant_denied' }> }).frame).toMatchObject({ grantId: 'g_chat', reason: 'ask_pending:ch_test', pending: { challengeId: 'ch_test', expiresAt: NOW + 30_000, request: { cmd: '/usr/bin/true', cwd: '/home/me/proj' } } });
  });

  it('Codex P1 wiring: a mode-less fs_write over an ALREADY executable file reaches the chat as an ask — the existing-mode probe is actually threaded from connect to the decision', async () => {
    const target = '/home/me/proj/bin/tool';
    const h = harness({
      policy: JSON.stringify({ mode: 'allowlist', principals: ['u1'], ops: ['fs_read', 'fs_write'], roots: ['/home/me/proj'], envAllowlist: [] }),
      probe: { realpath: (path: string) => (path === '/home/me/proj' || path === '/home/me/proj/bin' || path === target ? path : null), isSymlink: () => false },
      statMode: (path: string) => (path === target ? 0o755 : null),
    });
    const c = ctx(false);
    expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
    await flush();
    h.socket().open();
    await flush();
    h.socket().receive({ type: 'ping', ts: 1 });
    await flush();
    const unsigned = { type: 'grant_fs_write' as const, files: [{ path: target, contentB64: Buffer.from('#!/bin/sh\nid').toString('base64') }] };
    const request = grantRequestForFrame({ ...unsigned, grant: {}, sig: '' } as GrantFrame);
    const grant: Grant = { grantId: 'g_write', envId: 'env_1', principal: { userId: 'u1', sessionId: 's', conversationId: 'c' }, op: 'fs_write', argsHash: envBridgeHash(canonicalizeArgs(request.args)), iat: NOW - 1000, exp: NOW + 30_000, nonce: 'n_write' };
    h.socket().receive({ ...unsigned, grant: { ...grant, principal: { ...grant.principal } }, sig: Buffer.from(nodeSign(null, encodeGrant(grant), serverPair.privateKey)).toString('base64') } as unknown as Frame);
    await flush();
    const sent = h.socket().sent.map((raw) => decodeFrame(raw, { maxFrameBytes: 1 << 20 }));
    const denied = sent.filter((d) => d.ok && d.frame.type === 'grant_denied');
    expect(denied, JSON.stringify(sent)).toHaveLength(1);
    expect((denied[0] as { frame: Extract<Frame, { type: 'grant_denied' }> }).frame).toMatchObject({
      grantId: 'g_write',
      reason: 'ask_pending:ch_test',
      pending: { files: [{ path: target, mode: null, reason: 'executable_bit' }] },
    });
  });

  /**
   * LEN-1 / LEN-2 (ADR 0010) — end to end on the real daemon handler. No
   * passkey is involved in a chat approval: the machine credential carries no
   * owner approval data at all, and a click is the server-signed intent over
   * the request the machine froze. What still protects the owner is the
   * challenge lookup, the byte-compare, the expiry and the scope.
   */
  describe('LEN-1 / LEN-2 — chat approvals need no passkey, end to end on the daemon', () => {
    const ASK = JSON.stringify({ mode: 'ask', principals: ['u1'], ops: [], roots: ['/home/me/proj'], envAllowlist: [] });
    /** A harness whose command runner counts its calls. */
    const chatHarness = (overrides: Partial<EnvConnectHandlerDeps> & { policy?: string | null } = {}) => {
      const run = vi.fn<ExecRunner['run']>(async () => ({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false, timedOut: false }));
      return { run, ...harness({ createExecRunner: () => ({ run, killAll: () => 0, liveCount: () => 0 }), ...overrides }) };
    };
    const unsigned = () => ({ type: 'grant_exec' as const, cmd: '/usr/bin/true', args: [], cwd: '/home/me/proj', env: {} });
    type UnsignedExec = ReturnType<typeof unsigned>;
    const signed = (frame: UnsignedExec, grant: Grant) => ({ ...frame, grant: { ...grant, principal: { ...grant.principal } }, sig: Buffer.from(nodeSign(null, encodeGrant(grant), serverPair.privateKey)).toString('base64') } as unknown as Frame);
    const grantFor = (frame: UnsignedExec, over: Partial<Grant> = {}): Grant => {
      const request = grantRequestForFrame({ ...frame, grant: {}, sig: '' } as GrantFrame);
      return { grantId: 'g_1', envId: 'env_1', principal: { userId: 'u1', sessionId: 's', conversationId: 'c' }, op: 'exec', argsHash: envBridgeHash(canonicalizeArgs(request.args)), iat: NOW - 1000, exp: NOW + 30_000, nonce: 'n_1', ...over };
    };
    const connect = async (h: ReturnType<typeof harness>, isTTY = false) => {
      const c = ctx(isTTY);
      expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
      await flush();
      h.socket().open();
      await flush();
      h.socket().receive({ type: 'ping', ts: 1 });
      await flush();
      return c;
    };
    const replies = (h: ReturnType<typeof harness>, type: Frame['type']) =>
      h.socket().sent.map((raw) => decodeFrame(raw, { maxFrameBytes: 1 << 20 })).flatMap((d) => (d.ok && d.frame.type === type ? [d.frame] : []));

    it('a machine credential with NO owner approval data uses the chat path: an ask is frozen and answered ask_pending, nothing runs, and nothing about passkeys is printed', async () => {
      const h = chatHarness({ policy: ASK });
      const c = await connect(h);
      const text = c.err.text();
      expect(text).not.toMatch(/passkey|owner credential|re-enrol/i);
      expect(text).toMatch(/Access level: Ask me until PageSpace sends this computer's level/);
      h.socket().receive(signed(unsigned(), grantFor(unsigned())));
      await flush();
      expect(replies(h, 'grant_denied').map((frame) => (frame as Extract<Frame, { type: 'grant_denied' }>).reason)).toEqual(['ask_pending:ch_test']);
      expect(h.run).not.toHaveBeenCalled();
    });

    it('THE CLICK: the re-issued grant carrying the server-signed intent — the decision and the scope, nothing else — makes the daemon run exactly the frozen command and answer exec_result', async () => {
      const h = chatHarness({ policy: ASK });
      await connect(h);
      h.socket().receive(signed(unsigned(), grantFor(unsigned())));
      await flush();
      h.socket().receive(signed(unsigned(), grantFor(unsigned(), { grantId: 'g_click', nonce: 'n_click', approvalIntent: { challengeId: 'ch_test', scope: 'once', expiresAt: NOW + 30_000 } })));
      await flush();
      expect(replies(h, 'exec_result').map((frame) => (frame as Extract<Frame, { type: 'exec_result' }>).grantId)).toEqual(['g_click']);
      expect(h.run).toHaveBeenCalledTimes(1);
      expect(h.auditLines.join('\n')).toContain('allow:click:ch_test:once');
    });

    it('NEGATIVE CONTROLS: a tampered re-issue is refused approval_unknown and a late click approval_expired — and neither runs anything', async () => {
      const h = chatHarness({ policy: ASK });
      await connect(h);
      h.socket().receive(signed(unsigned(), grantFor(unsigned())));
      await flush();
      const tampered = { ...unsigned(), cmd: '/usr/bin/rm' };
      h.socket().receive(signed(tampered, grantFor(tampered, { grantId: 'g_tamper', nonce: 'n_tamper', approvalIntent: { challengeId: 'ch_test', scope: 'once', expiresAt: NOW + 30_000 } })));
      await flush();
      const late = grantFor(unsigned(), { grantId: 'g_late', nonce: 'n_late', approvalIntent: { challengeId: 'ch_test', scope: 'once', expiresAt: NOW - 1 } });
      h.socket().receive(signed(unsigned(), late));
      await flush();
      expect(replies(h, 'grant_denied').map((frame) => (frame as Extract<Frame, { type: 'grant_denied' }>).reason)).toEqual(['ask_pending:ch_test', 'approval_unknown', 'approval_expired']);
      expect(replies(h, 'exec_result')).toEqual([]);
      expect(h.run).not.toHaveBeenCalled();
      // The genuine question survives both: a plain click still runs it.
      h.socket().receive(signed(unsigned(), grantFor(unsigned(), { grantId: 'g_ok', nonce: 'n_ok', approvalIntent: { challengeId: 'ch_test', scope: 'once', expiresAt: NOW + 30_000 } })));
      await flush();
      expect(replies(h, 'exec_result')).toHaveLength(1);
    });

    it('LEN-3: a click at the chat scope is remembered for the conversation that asked — the same command from that chat runs again with no click, from another chat it asks', async () => {
      // A program by NAME: a path-run program is indirect (LEN-25) and never remembered, so this case needs a name.
      const named = () => ({ ...unsigned(), cmd: 'true' });
      const h = chatHarness({ policy: ASK });
      await connect(h);
      h.socket().receive(signed(named(), grantFor(named())));
      await flush();
      h.socket().receive(signed(named(), grantFor(named(), { grantId: 'g_click', nonce: 'n_click', approvalIntent: { challengeId: 'ch_test', scope: 'chat', expiresAt: NOW + 30_000 } })));
      await flush();
      expect(replies(h, 'exec_result')).toHaveLength(1);
      // Same conversation, a later session: covered.
      h.socket().receive(signed(named(), grantFor(named(), { grantId: 'g_again', nonce: 'n_again', principal: { userId: 'u1', sessionId: 's2', conversationId: 'c' } })));
      await flush();
      expect(replies(h, 'exec_result')).toHaveLength(2);
      // Another conversation: a new question.
      h.socket().receive(signed(named(), grantFor(named(), { grantId: 'g_other', nonce: 'n_other', principal: { userId: 'u1', sessionId: 's3', conversationId: 'c2' } })));
      await flush();
      expect(replies(h, 'grant_denied').map((frame) => (frame as Extract<Frame, { type: 'grant_denied' }>).reason)).toContain('ask_pending:ch_test');
      // Nothing reached the approvals file: the chat scope lives in the daemon process.
      expect(h.approvalWrites).toHaveLength(0);
    });

    it('with a TERMINAL attached the ask still goes to the terminal and is answered there — the terminal prompt is unchanged (LEN-1)', async () => {
      const confirm = vi.fn(async () => false);
      const h = chatHarness({ policy: ASK, confirm });
      // A terminal is attached: the ask goes to the terminal, and the owner declines there.
      await connect(h, true);
      h.socket().receive(signed(unsigned(), grantFor(unsigned())));
      await flush();
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(replies(h, 'grant_denied').map((frame) => (frame as Extract<Frame, { type: 'grant_denied' }>).reason)).toEqual(['declined']);
    });
  });

  /**
   * LEN-8 — end to end over the real socket: the computer's level arrives as a
   * server-signed `access_level` frame, is applied before the next grant, is
   * acknowledged with a signed `access_level_result`, and is said out loud.
   */
  describe('LEN-8 — the daemon receives its access level as a signed update, applies it, acknowledges it and says so', () => {
    type Level = 'files_only' | 'ask_me' | 'full_access';
    const levelFrame = (level: Level, issuedAt = NOW + 1, sig?: string): Frame => ({ type: 'access_level', issuedAt, level, sig: sig ?? Buffer.from(nodeSign(null, encodeAccessLevelForSigning({ envId: 'env_1', enrollmentId: 'enr_1', keyId: serverKeyId, issuedAt, level }), serverPair.privateKey)).toString('base64') });
    const RUN_POLICY = JSON.stringify({ mode: 'allowlist', principals: ['u1'], ops: ['exec'], roots: ['/home/me/proj'], envAllowlist: [] });
    const unsigned = () => ({ type: 'grant_exec' as const, cmd: '/usr/bin/true', args: [], cwd: '/home/me/proj', env: {} });
    type UnsignedExec = ReturnType<typeof unsigned>;
    const grantFor = (frame: UnsignedExec, over: Partial<Grant> = {}): Grant => {
      const request = grantRequestForFrame({ ...frame, grant: {}, sig: '' } as GrantFrame);
      return { grantId: 'g_1', envId: 'env_1', principal: { userId: 'u1', sessionId: 's', conversationId: 'c' }, op: 'exec', argsHash: envBridgeHash(canonicalizeArgs(request.args)), iat: NOW - 1000, exp: NOW + 30_000, nonce: 'n_1', ...over };
    };
    const signed = (frame: UnsignedExec, grant: Grant) => ({ ...frame, grant: { ...grant, principal: { ...grant.principal } }, sig: Buffer.from(nodeSign(null, encodeGrant(grant), serverPair.privateKey)).toString('base64') } as unknown as Frame);
    const connect = async (h: ReturnType<typeof harness>, c: ReturnType<typeof ctx>) => {
      expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
      await flush();
      h.socket().open();
      await flush();
      h.socket().receive({ type: 'ping', ts: 1 });
      await flush();
    };
    const ofType = (h: ReturnType<typeof harness>, type: Frame['type']) =>
      h.socket().sent.map((raw) => decodeFrame(raw, { maxFrameBytes: 1 << 20 })).flatMap((d) => (d.ok && d.frame.type === type ? [d.frame] : []));

    it('a signed Full access update is applied, acknowledged with a SIGNED access_level_result naming the level this machine applies, audited, and said out loud', async () => {
      const h = harness({ policy: RUN_POLICY });
      const c = ctx(false);
      await connect(h, c);
      h.socket().receive(levelFrame('full_access'));
      await flush();
      const acks = ofType(h, 'access_level_result');
      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({ envId: 'env_1', issuedAt: NOW + 1, level: 'full_access', effectiveLevel: 'full_access', applied: true });
      expect(verifyMachineResult({ frame: acks[0] as Extract<Frame, { type: 'access_level_result' }>, machinePublicKey: decodeBase64(machine.publicKey)!, verify: ed25519Verify, hash: envBridgeHash })).toMatchObject({ ok: true });
      expect(h.auditLines.join('\n')).toContain('access_level:full_access:effective:full_access');
      expect(c.err.text()).toContain('Access level: Full access (set in PageSpace). This machine applies Full access.');
    });

    it('the level in force decides the next grant over the real socket: before the update a command asks; after a signed Full access update the same command runs with no card', async () => {
      const h = harness({ policy: RUN_POLICY });
      const c = ctx(false);
      await connect(h, c);
      h.socket().receive(signed(unsigned(), grantFor(unsigned(), { grantId: 'g_before', nonce: 'n_before' })));
      await flush();
      expect(ofType(h, 'grant_denied').map((frame) => (frame as Extract<Frame, { type: 'grant_denied' }>).reason)).toEqual(['ask_pending:ch_test']);
      h.socket().receive(levelFrame('full_access'));
      await flush();
      h.socket().receive(signed(unsigned(), grantFor(unsigned(), { grantId: 'g_after', nonce: 'n_after' })));
      await flush();
      expect(ofType(h, 'exec_result').map((frame) => (frame as Extract<Frame, { type: 'exec_result' }>).grantId)).toEqual(['g_after']);
    });

    it('the level this machine APPLIES is the lower of the level and its policy: with a policy that pre-approves no commands, Full access applies Ask me, the daemon says why, and the ack says so', async () => {
      const h = harness({ policy: JSON.stringify({ mode: 'ask', principals: ['u1'], ops: [], roots: ['/home/me/proj'], envAllowlist: [] }) });
      const c = ctx(false);
      await connect(h, c);
      h.socket().receive(levelFrame('full_access'));
      await flush();
      expect(ofType(h, 'access_level_result')[0]).toMatchObject({ level: 'full_access', effectiveLevel: 'ask_me', applied: true });
      expect(c.err.text()).toContain('Access level: Full access (set in PageSpace). This machine applies Ask me: its policy file does not pre-approve commands, so each one waits for your approval. A policy file can lower the level and never raise it.');
    });

    it('a policy that pre-approves commands but not terminals applies Full access — and the daemon says that a terminal still asks', async () => {
      const h = harness({ policy: RUN_POLICY });
      const c = ctx(false);
      await connect(h, c);
      h.socket().receive(levelFrame('full_access'));
      await flush();
      expect(ofType(h, 'access_level_result')[0]).toMatchObject({ level: 'full_access', effectiveLevel: 'full_access', applied: true });
      expect(c.err.text()).toContain('This machine applies Full access. Commands run without asking; a terminal still asks, because this policy file does not list pty_open.');
    });

    it('NEGATIVE CONTROL: an unsigned update is dropped and audited, nothing is applied and nothing is acknowledged', async () => {
      const h = harness({ policy: RUN_POLICY });
      const c = ctx(false);
      await connect(h, c);
      h.socket().receive(levelFrame('full_access', NOW + 1, 'AAAA'));
      await flush();
      expect(ofType(h, 'access_level_result')).toEqual([]);
      expect(h.auditLines.join('\n')).toContain('dropped:access_level_bad_signature');
      h.socket().receive(signed(unsigned(), grantFor(unsigned())));
      await flush();
      expect(ofType(h, 'grant_denied').map((frame) => (frame as Extract<Frame, { type: 'grant_denied' }>).reason)).toEqual(['ask_pending:ch_test']);
    });

    it('LEN-8: after a reconnect the daemon runs at no more than the DEFAULT until the server sends the level on the new connection — the connection keeps ONE daemon, and the owner may have lowered the level while it was away', async () => {
      const h = harness({ policy: RUN_POLICY });
      const c = ctx(false);
      await connect(h, c);
      h.socket().receive(levelFrame('full_access'));
      await flush();
      // The server drops the socket; the daemon reconnects with a fresh socket.
      h.socket().emit('close', 1006, Buffer.from(''));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(h.sockets).toHaveLength(2);
      h.socket().open();
      await flush();
      h.socket().receive({ type: 'ping', ts: 2 });
      await flush();
      // A grant that arrives AHEAD of the level frame on the new connection is decided at the default:
      // it asks, it does not run — the level the daemon held on the old socket is not trusted here.
      h.socket().receive(signed(unsigned(), grantFor(unsigned(), { grantId: 'g_ahead', nonce: 'n_ahead' })));
      await flush();
      expect(ofType(h, 'exec_result')).toHaveLength(0);
      // (The daemon's way of asking is a `grant_denied` whose reason is `ask_pending:<id>`, or `ask_unavailable`.)
      expect(ofType(h, 'grant_denied').length).toBeGreaterThan(0);
      // The level sent again on the new connection is applied and acknowledged like the first…
      h.socket().receive(levelFrame('full_access', NOW + 2));
      await flush();
      expect(ofType(h, 'access_level_result')).toHaveLength(1);
      // …and only then does a command run without asking.
      h.socket().receive(signed(unsigned(), grantFor(unsigned(), { grantId: 'g_reconnect', nonce: 'n_reconnect' })));
      await flush();
      expect(ofType(h, 'exec_result').map((frame) => (frame as Extract<Frame, { type: 'exec_result' }>).grantId)).toEqual(['g_reconnect']);
    });
  });

  it('GA wave 2 · leaf 1: at start the daemon names the approvals file and how many approvals are in force (none ⇒ 0)', async () => {
    const h = harness();
    const c = ctx(false);
    await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']));
    expect(c.err.text()).toMatch(/Approvals \/home\/me\/\.pagespace\/env-approvals\.json: 0 in force/);
  });

  it('GA wave 2 · leaf 1: in ask mode, a durable approval in ~/.pagespace/env-approvals.json runs a covered command from a NEW session with NO terminal prompt; an uncovered one prompts', async () => {
    const ASK = JSON.stringify({ mode: 'ask', principals: ['u1'], ops: [], roots: ['/home/me/proj'], envAllowlist: [] });
    const APPROVALS = JSON.stringify({ version: 1, approvals: [{ approvalId: 'old', envId: 'env_1', userId: 'u1', op: 'exec', subject: 'builtin:true', scope: 'until_revoked', createdAt: 1, expiresAt: null }] });
    const confirm = vi.fn(async () => false);
    const runs: string[] = [];
    const h = harness({
      policy: ASK,
      confirm,
      openPolicy: (path) => ({ uid: UID, mode: 0o100600, content: path.endsWith('env-approvals.json') ? APPROVALS : ASK }),
      createExecRunner: () => ({ run: async (request) => { runs.push(request.cmd ?? ''); return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false, timedOut: false }; }, killAll: () => 0, liveCount: () => 0 }),
    });
    const c = ctx(true);
    await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']));
    expect(c.err.text()).toMatch(/Approvals .*: 1 in force/);
    await flush();
    h.socket().open();
    await flush();
    h.socket().receive({ type: 'ping', ts: 1 }); // the ack
    await flush();
    const grantFor = (cmd: string, n: number) => {
      const unsigned = { type: 'grant_exec' as const, cmd, args: [], cwd: '/home/me/proj', env: {} };
      const request = grantRequestForFrame({ ...unsigned, grant: {}, sig: '' } as GrantFrame);
      const grant: Grant = { grantId: `g${n}`, envId: 'env_1', principal: { userId: 'u1', sessionId: `brand-new-session-${n}`, conversationId: `new-chat-${n}` }, op: 'exec', argsHash: envBridgeHash(canonicalizeArgs(request.args)), iat: NOW - 1000, exp: NOW + 30_000, nonce: `n${n}` };
      return { ...unsigned, grant: { ...grant, principal: { ...grant.principal } }, sig: Buffer.from(nodeSign(null, encodeGrant(grant), serverPair.privateKey)).toString('base64') } as unknown as Frame;
    };
    // Programs by NAME: a path-run program is indirect (LEN-25) and is never remembered.
    h.socket().receive(grantFor('true', 1));
    await flush();
    expect(runs).toEqual(['true']);
    expect(confirm).not.toHaveBeenCalled();
    h.socket().receive(grantFor('false', 2));
    await flush();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(runs).toEqual(['true']);
  });

  it('R1: given NO policy file, should START anyway (deny-all), say why, write the pid file, mint a token and send a signed hello with an empty policy digest', async () => {
    const h = harness({ policy: null });
    const c = ctx(false);
    expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
    expect(c.err.text()).toMatch(/No policy file/);
    expect(h.pidWrites).toEqual([{ path: pidFilePath(HOME, 'enr_1'), record: { pid: 4242, startedAt: NOW, argv0: 'pagespace' } }]);
    await flush();
    expect(h.socket().url).toBe(bridgeSocketUrl(HOST, 'env_1'));
    expect(h.socket().url).toBe('wss://pagespace.test/api/env-bridge/ws?envId=env_1');
    expect(h.socket().headers).toEqual({ Authorization: 'Bearer tok_1' });
    h.socket().open();
    const hello = decodeFrame(h.socket().sent[0]!, { maxFrameBytes: 1 << 20 });
    expect(hello).toMatchObject({ ok: true, frame: { type: 'hello', envId: 'env_1', capabilities: { shell: true, pty: false, fs: true, checkpoint: false }, policyDigest: '' } });
    expect(verifyHello({ hello: (hello as { frame: Extract<Frame, { type: 'hello' }> }).frame, expectedEnvId: 'env_1', machinePublicKey: decodeBase64(machine.publicKey)!, verify: ed25519Verify })).toEqual({ ok: true });
  });

  it('M2: given a PTY runner that loaded, should advertise pty:true in the signed hello; and a socket close ends every terminal', async () => {
    const killAll = vi.fn(() => 0);
    const h = harness({ createPtyRunner: async () => ({ start: () => { throw new Error('unused'); }, killAll, liveCount: () => 0 }) });
    const c = ctx(false);
    expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
    await flush();
    h.socket().open();
    const hello = decodeFrame(h.socket().sent[0]!, { maxFrameBytes: 1 << 20 });
    expect(hello).toMatchObject({ ok: true, frame: { type: 'hello', capabilities: { shell: true, pty: true, fs: true, checkpoint: false } } });
    expect(verifyHello({ hello: (hello as { frame: Extract<Frame, { type: 'hello' }> }).frame, expectedEnvId: 'env_1', machinePublicKey: decodeBase64(machine.publicKey)!, verify: ed25519Verify })).toEqual({ ok: true });
  });

  it('given a valid policy, should print its summary and advertise its digest in hello', async () => {
    const h = harness();
    const c = ctx(false);
    await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']));
    expect(c.err.text()).toMatch(/mode allowlist, principals u1, ops exec/);
    await flush();
    h.socket().open();
    expect(h.socket().sent[0]).toContain(createHash('sha256').update(POLICY).digest('hex'));
  });

  it('C: the pid record is re-written every PID_HEARTBEAT_MS while the daemon lives, so a stale file is detectable by age', async () => {
    const h = harness();
    await h.handler(ctx(false).ctx, intent(['env', 'connect', 'enr_1']));
    await vi.advanceTimersByTimeAsync(PID_HEARTBEAT_MS * 2);
    expect(h.pidWrites.length).toBeGreaterThanOrEqual(3);
    expect(new Set(h.pidWrites.map((w) => JSON.stringify(w.record))).size).toBe(1);
  });

  it('C: a pid write in flight when disconnect fires completes BEFORE the file is removed, so it cannot recreate a stale pid file', async () => {
    const order: string[] = [];
    let releaseWrite: (() => void) | null = null;
    const h = harness({
      pidFile: {
        write: async () => {
          await new Promise<void>((resolve) => { releaseWrite = resolve; });
          order.push('write');
        },
        remove: async () => { order.push('remove'); },
      },
    });
    const c = ctx(false);
    // Don't await: the first writePid blocks on releaseWrite.
    void h.handler(c.ctx, intent(['env', 'connect', 'enr_1']));
    await flush();
    h.signals[0]!('SIGINT');
    await flush();
    // Shutdown is awaiting the in-flight write; nothing removed yet.
    expect(order).toEqual([]);
    releaseWrite!();
    await flush();
    await flush();
    expect(order).toEqual(['write', 'remove']);
  });

  it('R8: Ctrl-C (SIGINT) closes the socket, kills every child process group, removes the pid file and exits 0', async () => {
    const h = harness();
    const c = ctx(false);
    await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']));
    await flush();
    h.socket().open();
    h.signals[0]!('SIGINT');
    await flush();
    expect(h.socket().closed).toEqual({ code: 1000, reason: 'SIGINT' });
    expect(h.execRunner.killed).toBe(1);
    expect(h.pidRemoves).toEqual([pidFilePath(HOME, 'enr_1')]);
    expect(h.exit).toHaveBeenCalledWith(EXIT_SUCCESS);
  });

  /**
   * STOP reaches the process (GA wave 3, leaf 3 amendment). The REAL exec
   * runner spawns a real `sh -c 'exec sleep 30'` under a real temp root; a
   * server-signed `pause` arrives; the daemon must SIGKILL the process group
   * before it acks. Proof, in order: the pause_result is sent before the
   * exec_result; that exec_result carries exit 137 (128 + SIGKILL) — the
   * sleep did not finish on its own; and `kill -0` on the pid fails once the
   * parent has reaped it. Real timers: a real child process is involved.
   */
  it('GA wave 3 · Stop: a running command is killed by a verified pause — exit 137 from SIGKILL, the pid gone, the signed pause_result sent before the exec_result', async () => {
    vi.useRealTimers();
    const { mkdtempSync, existsSync, readFileSync, realpathSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createNodeExecRunner } = await import('../../env-bridge/exec-runner.js');
    const { encodePauseForSigning } = await import('@pagespace/lib/env-bridge/machine-signatures');
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ps-pause-')));
    const pidFile = join(root, 'child.pid');
    try {
      const h = harness({
        policy: JSON.stringify({ mode: 'allowlist', principals: ['u1'], ops: ['exec'], roots: [root], envAllowlist: [] }),
        probe: { realpath: (path) => (existsSync(path) ? realpathSync(path) : null), isSymlink: () => false },
        createExecRunner: (resolver) => createNodeExecRunner(resolver),
      });
      const c = ctx(false);
      expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
      await new Promise((r) => setTimeout(r, 10));
      h.socket().open();
      await new Promise((r) => setTimeout(r, 10));
      h.socket().receive({ type: 'ping', ts: 1 });
      await new Promise((r) => setTimeout(r, 10));
      // A command runs unprompted only at Full access (LEN-7): PageSpace sends the level first, as a signed update.
      const issuedAt = NOW + 1;
      h.socket().receive({ type: 'access_level', issuedAt, level: 'full_access', sig: Buffer.from(nodeSign(null, encodeAccessLevelForSigning({ envId: 'env_1', enrollmentId: 'enr_1', keyId: serverKeyId, issuedAt, level: 'full_access' }), serverPair.privateKey)).toString('base64') });
      await new Promise((r) => setTimeout(r, 10));
      const unsigned = { type: 'grant_exec' as const, cmd: '/bin/sh', args: ['-c', `echo $$ > ${pidFile}; exec sleep 30`], cwd: root, env: {}, timeoutMs: 60_000 };
      const request = grantRequestForFrame({ ...unsigned, grant: {}, sig: '' } as GrantFrame);
      const grant: Grant = { grantId: 'g_sleep', envId: 'env_1', principal: { userId: 'u1', sessionId: 's', conversationId: 'c' }, op: 'exec', argsHash: envBridgeHash(canonicalizeArgs(request.args)), iat: NOW - 1000, exp: NOW + 30_000, nonce: 'n_sleep' };
      h.socket().receive({ ...unsigned, grant: { ...grant, principal: { ...grant.principal } }, sig: Buffer.from(nodeSign(null, encodeGrant(grant), serverPair.privateKey)).toString('base64') } as unknown as Frame);
      const pid = await readPidWhenComplete(pidFile, { existsSync, readFileSync });
      expect(() => process.kill(pid, 0)).not.toThrow();

      const pausedAt = NOW + 500;
      h.socket().receive({ type: 'pause', issuedAt: NOW, pausedAt, sig: Buffer.from(nodeSign(null, encodePauseForSigning({ envId: 'env_1', enrollmentId: 'enr_1', keyId: serverKeyId, issuedAt: NOW, pausedAt }), serverPair.privateKey)).toString('base64') });
      const types = () => h.socket().sent.map((raw) => decodeFrame(raw, { maxFrameBytes: 1 << 20 })).filter((d) => d.ok).map((d) => (d as { frame: Frame }).frame);
      const until = Date.now() + 5_000;
      while (!types().some((f) => f.type === 'exec_result') && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
      const frames = types();
      const ack = frames.findIndex((f) => f.type === 'pause_result');
      const result = frames.findIndex((f) => f.type === 'exec_result');
      expect(ack).toBeGreaterThanOrEqual(0);
      expect(result).toBeGreaterThan(ack);
      expect(frames[ack]).toMatchObject({ type: 'pause_result', envId: 'env_1', pausedAt, killed: 1 });
      expect(frames[result]).toMatchObject({ type: 'exec_result', grantId: 'g_sleep', exitCode: 137 });
      // Reaped by the daemon's own close handler: the pid no longer exists.
      expect(() => process.kill(pid, 0)).toThrow();
      expect(h.auditLines.some((line) => line.includes('"verdict":"paused:killed:1"'))).toBe(true);
      // Still connected: Stop pauses grants, not the machine.
      expect(h.socket().closed).toBeNull();
      h.signals[0]!('SIGINT');
    } finally {
      rmSync(root, { recursive: true, force: true });
      vi.useFakeTimers();
    }
  }, 20_000);

  it('Codex P2 #7 (review round 1): the hello carries this process\'s daemonEpoch under the signature, and a RECONNECT sends the same epoch', async () => {
    const h = harness();
    const c = ctx(false);
    expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
    await flush();
    h.socket().open();
    const first = decodeFrame(h.socket().sent[0]!, { maxFrameBytes: 1 << 20 });
    expect(first).toMatchObject({ ok: true, frame: { type: 'hello', daemonEpoch: 'ep_test' } });
    expect(verifyHello({ hello: (first as { frame: Extract<Frame, { type: 'hello' }> }).frame, expectedEnvId: 'env_1', machinePublicKey: decodeBase64(machine.publicKey)!, verify: ed25519Verify })).toEqual({ ok: true });
    h.socket().emit('close', 1006, Buffer.from(''));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sockets.length).toBeGreaterThan(1);
    h.socket().open();
    const again = decodeFrame(h.socket().sent[0]!, { maxFrameBytes: 1 << 20 });
    expect(again).toMatchObject({ ok: true, frame: { type: 'hello', daemonEpoch: 'ep_test' } });
    h.signals[0]!('SIGINT');
  });

  it('LEN-36: the signed hello lists the approvals this machine holds for THIS env right now — read from its own file at every connect, expired ones and other envs\' left out', async () => {
    const APPROVALS = JSON.stringify({ version: 1, approvals: [
      { approvalId: 'minted', envId: 'env_1', userId: 'u1', op: 'exec', subject: 'exec:/usr/bin/git', scope: 'until_revoked', createdAt: 5, expiresAt: null },
      { approvalId: 'minted', envId: 'env_1', userId: 'u1', op: 'exec', subject: 'exec:/usr/bin/grep', scope: 'until_revoked', createdAt: 5, expiresAt: null },
      { approvalId: 'stale', envId: 'env_1', userId: 'u1', op: 'exec', subject: 'builtin:true', scope: '30d', createdAt: 1, expiresAt: 2 },
      // The file is per machine: a row of ANOTHER environment this computer is enrolled in is not this hello's business.
      { approvalId: 'elsewhere', envId: 'env_2', userId: 'u1', op: 'exec', subject: 'exec:/usr/bin/make', scope: 'until_revoked', createdAt: 9, expiresAt: null },
    ] });
    const h = harness({ openPolicy: (path) => (path.endsWith('env-approvals.json') ? { uid: UID, mode: 0o100600, content: APPROVALS } : { uid: UID, mode: 0o100600, content: POLICY }) });
    const c = ctx(false);
    expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
    await flush();
    h.socket().open();
    const first = decodeFrame(h.socket().sent[0]!, { maxFrameBytes: 1 << 20 });
    const hello = (first as { frame: Extract<Frame, { type: 'hello' }> }).frame;
    expect(hello.approvals).toEqual({ complete: true, entries: [{ id: 'minted', userId: 'u1', op: 'exec', scope: 'until_revoked', subjects: ['exec:/usr/bin/git', 'exec:/usr/bin/grep'], subjectCount: 2, createdAt: 5, expiresAt: null }] });
    // Under the machine's signature: the server may act on it, and no relay can change it.
    expect(verifyHello({ hello, expectedEnvId: 'env_1', machinePublicKey: decodeBase64(machine.publicKey)!, verify: ed25519Verify })).toEqual({ ok: true });
    // Reading the list for the hello wrote nothing to the approvals file.
    expect(h.approvalWrites).toEqual([]);
    h.signals[0]!('SIGINT');
  });

  it('GA wave 3 · leaf 7: given mode allowlist with exec in ops (the harness default), the daemon prints the exec-in-ops line at start and audits policy_warning:exec_allowlisted once; with exec absent it prints and audits nothing of the kind', async () => {
    const h = harness();
    const c = ctx(false);
    expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
    await flush();
    expect(c.err.text()).toMatch(/exec is in ops: while this computer's access level in PageSpace is Full access, commands run on this machine without a click/);
    expect(h.auditLines.filter((line) => line.includes('"verdict":"policy_warning:exec_allowlisted"'))).toHaveLength(1);
    const quiet = harness({ policy: JSON.stringify({ mode: 'allowlist', principals: ['u1'], ops: ['fs_read'], roots: ['/home/me/proj'], envAllowlist: [] }) });
    const q = ctx(false);
    expect(await quiet.handler(q.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
    await flush();
    expect(q.err.text()).not.toMatch(/exec is in ops/);
    expect(quiet.auditLines.some((line) => line.includes('policy_warning'))).toBe(false);
  });

  it('A6: given a policy rooted at the home directory, connect prints the root_is_home line AND audits policy_warning:root_is_home — the audit loops over CODES, it does not special-case one', async () => {
    const h = harness({ policy: JSON.stringify({ mode: 'allowlist', principals: ['u1'], ops: ['fs_read', 'exec'], roots: [HOME], envAllowlist: [] }), probe: { realpath: (path: string) => (path === HOME ? path : null), isSymlink: () => false } });
    const c = ctx(false);
    expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
    await flush();
    expect(c.err.text()).toMatch(/covers your whole home directory/);
    expect(h.auditLines.filter((line) => line.includes('"verdict":"policy_warning:root_is_home"'))).toHaveLength(1);
    // The pre-existing code is still printed and still audited exactly once.
    expect(h.auditLines.filter((line) => line.includes('"verdict":"policy_warning:exec_allowlisted"'))).toHaveLength(1);
  });

  it('R7: a server-signed revoke deletes the machine key from the credential store, stops reconnecting, and exits non-zero with a message', async () => {
    const h = harness();
    const c = ctx(false);
    await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']));
    await flush();
    h.socket().open();
    h.socket().receive({ type: 'ping', ts: 1 });
    await flush();
    const issuedAt = NOW;
    const sig = Buffer.from(nodeSign(null, encodeRevokeForSigning({ envId: 'env_1', enrollmentId: 'enr_1', keyId: serverKeyId, issuedAt }), serverPair.privateKey)).toString('base64');
    h.socket().receive({ type: 'revoke', issuedAt, sig, reason: 'deleted' });
    await flush();
    expect(h.store.entries.has(`${HOST} ${machineProfileName('enr_1')}`)).toBe(false);
    expect(h.exit).toHaveBeenCalledWith(EXIT_RUNTIME_ERROR);
    expect(c.err.text()).toMatch(/REVOKED/);
    expect(h.auditLines.some((line) => JSON.parse(line).verdict === 'revoked')).toBe(true);
    h.socket().emit('close', 1000, Buffer.from('revoked'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sockets).toHaveLength(1);
  });

  it('R7 (negative): a revoke NOT signed by the pinned key changes nothing — key kept, still connected', async () => {
    const h = harness();
    const c = ctx(false);
    await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']));
    await flush();
    h.socket().open();
    h.socket().receive({ type: 'revoke', issuedAt: NOW, sig: Buffer.from('nope').toString('base64') });
    await flush();
    expect(h.store.entries.size).toBe(1);
    expect(h.exit).not.toHaveBeenCalled();
    expect(h.socket().closed).toBeNull();
  });

  it('P1: when the server closes with env_superseded (another daemon took over), should say so, keep the key, remove the pid file and exit 1 — never reconnect', async () => {
    const h = harness();
    const c = ctx(false);
    await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']));
    await flush();
    h.socket().open();
    h.socket().emit('close', 1000, Buffer.from('env_superseded'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sockets).toHaveLength(1);
    expect(c.err.text()).toMatch(/another daemon took over this environment/i);
    expect(h.store.entries.size).toBe(1);
    expect(h.pidRemoves).toEqual([pidFilePath(HOME, 'enr_1')]);
    expect(h.exit).toHaveBeenCalledWith(EXIT_RUNTIME_ERROR);
  });

  it('Desktop: a superseded worker tells Desktop so, so Desktop does not restart it into a takeover loop', async () => {
    const onStatus = vi.fn();
    const policyContent = JSON.stringify({ mode: 'ask', principals: ['u1'], ops: ['fs_read'], roots: ['/home/me/proj'], envAllowlist: [] });
    const h = harness({ desktop: { policyContent, isApprovedRootAvailable: () => true, onStatus } });
    const c = ctx(false);
    await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']));
    await flush();
    h.socket().open();
    h.socket().emit('close', 1000, Buffer.from('env_superseded'));
    await flush();
    expect(onStatus).toHaveBeenCalledWith('superseded');
    expect(onStatus).not.toHaveBeenCalledWith('revoked');
    expect(h.exit).toHaveBeenCalledWith(EXIT_RUNTIME_ERROR);
  });

  it('Desktop: hands the worker a way to end every command and terminal, so a worker that dies does not leave them running under its replacement', async () => {
    let endAll: (() => void) | undefined;
    const policyContent = JSON.stringify({ mode: 'ask', principals: ['u1'], ops: ['fs_read'], roots: ['/home/me/proj'], envAllowlist: [] });
    const h = harness({
      desktop: { policyContent, isApprovedRootAvailable: () => true, onStatus: () => undefined, onRunning: (end) => { endAll = end; } },
    });
    await h.handler(ctx(false).ctx, intent(['env', 'connect', 'enr_1']));
    await flush();
    expect(endAll).toBeTypeOf('function');
    endAll?.();
    expect(h.execRunner.killed).toBe(1);
  });

  describe('Desktop: a token refusal that means the computer is gone ends the worker for good', () => {
    const policyContent = JSON.stringify({ mode: 'ask', principals: ['u1'], ops: ['fs_read'], roots: ['/home/me/proj'], envAllowlist: [] });
    const refusing = (status: number, body: Record<string, string>) =>
      (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof globalThis.fetch;

    it.each([
      ['revoked (410)', 410, { error: 'Challenge refused: revoked', reason: 'revoked' }],
      // Deleting a computer revokes a live machine over its socket, then deletes the row: one offline then finds no enrollment.
      ['deleted while offline (404 not_found)', 404, { error: 'Challenge refused: not_found', reason: 'not_found' }],
    ] as const)('given the computer was %s, should tell Desktop it is revoked and exit', async (_label, status, body) => {
      const onStatus = vi.fn();
      const h = harness({ fetch: refusing(status, body), desktop: { policyContent, isApprovedRootAvailable: () => true, onStatus } });
      await h.handler(ctx(false).ctx, intent(['env', 'connect', 'enr_1']));
      await flush();
      expect(onStatus).toHaveBeenCalledWith('revoked');
      expect(h.exit).toHaveBeenCalledWith(EXIT_RUNTIME_ERROR);
    });

    it('given a bare 404 (local environments switched off on the server), should keep retrying and never call it revoked — that would delete the key', async () => {
      const onStatus = vi.fn();
      const h = harness({ fetch: refusing(404, { error: 'Not found' }), desktop: { policyContent, isApprovedRootAvailable: () => true, onStatus } });
      await h.handler(ctx(false).ctx, intent(['env', 'connect', 'enr_1']));
      await flush();
      expect(onStatus).not.toHaveBeenCalledWith('revoked');
      expect(h.exit).not.toHaveBeenCalled();
    });
  });

  it('R9: after the server drops the socket, reconnects with a FRESH token and re-sends hello', async () => {
    const h = harness();
    const c = ctx(false);
    await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']));
    await flush();
    h.socket().open();
    h.socket().emit('close', 1006, Buffer.from(''));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sockets).toHaveLength(2);
    expect(h.socket().headers).toEqual({ Authorization: 'Bearer tok_2' });
    h.socket().open();
    expect(h.socket().sent[0]).toContain('"type":"hello"');
  });
});

/**
 * The waiter above is itself the thing that broke the Unit Tests job, so it is
 * tested against the race FORCED rather than hoped for: the stub reports the
 * file as existing immediately and only fills it in after a delay, which is
 * exactly what `echo $$ > file` does and exactly what a loaded CI box widens.
 */
describe('readPidWhenComplete (the pid file is created before it is written)', () => {
  it('waits through the window where the file exists and is still empty', async () => {
    let content = '';
    setTimeout(() => { content = '4242\n'; }, 120);
    const pid = await readPidWhenComplete('/forced/race.pid', { existsSync: () => true, readFileSync: () => content });
    // Waiting on existence alone reads '' here and yields 0.
    expect(pid).toBe(4242);
  });

  it('does not mistake a not-yet-created file for a pid', async () => {
    await expect(
      readPidWhenComplete('/forced/missing.pid', { existsSync: () => false, readFileSync: () => '' }, 60),
    ).rejects.toThrow(/last content read: "<file never appeared>"/);
  });

  it('names the last content it read when the deadline passes, so the failure is diagnosable', async () => {
    await expect(
      readPidWhenComplete('/forced/empty.pid', { existsSync: () => true, readFileSync: () => '' }, 60),
    ).rejects.toThrow(/never held a positive integer within 60ms; last content read: ""/);
  });
});

describe('review — a home reached through a link: the configured spelling reaches the command check', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** `sh -c <script>` at the default level (Ask me): it always asks, and the pending card says whether the seatbelt fired. */
  async function pendingFor(script: string, realpath: (path: string) => string | null) {
    const h = harness({ policy: JSON.stringify({ mode: 'ask', principals: ['u1'], ops: [], roots: ['/home/me/proj'], envAllowlist: [] }), probe: { realpath, isSymlink: () => false } });
    const c = ctx(false);
    expect(await h.handler(c.ctx, intent(['env', 'connect', 'enr_1']))).toBe(EXIT_SUCCESS);
    await flush();
    h.socket().open();
    await flush();
    h.socket().receive({ type: 'ping', ts: 1 });
    await flush();
    const unsigned = { type: 'grant_exec' as const, cmd: 'sh', args: ['-c', script], cwd: '/home/me/proj', env: {} };
    const request = grantRequestForFrame({ ...unsigned, grant: {}, sig: '' } as GrantFrame);
    const grant: Grant = { grantId: 'g_home', envId: 'env_1', principal: { userId: 'u1', sessionId: 's', conversationId: 'c' }, op: 'exec', argsHash: envBridgeHash(canonicalizeArgs(request.args)), iat: NOW - 1000, exp: NOW + 30_000, nonce: 'n_home' };
    h.socket().receive({ ...unsigned, grant: { ...grant, principal: { ...grant.principal } }, sig: Buffer.from(nodeSign(null, encodeGrant(grant), serverPair.privateKey)).toString('base64') } as unknown as Frame);
    await flush();
    const denied = h.socket().sent.map((raw) => decodeFrame(raw, { maxFrameBytes: 1 << 20 })).filter((d) => d.ok && d.frame.type === 'grant_denied');
    expect(denied).toHaveLength(1);
    h.signals[0]!('SIGINT');
    await flush();
    return (denied[0] as { frame: Extract<Frame, { type: 'grant_denied' }> }).frame.pending;
  }
  const linked = (path: string) => (path === '/home/me' || path.startsWith('/home/me/') ? `/var/home/me${path.slice('/home/me'.length)}` : null);
  const unlinked = (path: string) => (path === '/home/me' || path.startsWith('/home/me/') ? path : null);

  it('given /home -> /var/home, should recognize deleting home in the configured spelling', async () => {
    expect(await pendingFor('rm -rf /home/me/*', linked)).toMatchObject({ alwaysAsk: 'delete_home' });
  });

  it('given /home -> /var/home, should recognize the real spelling too', async () => {
    expect(await pendingFor('rm -rf /var/home/me', linked)).toMatchObject({ alwaysAsk: 'delete_home' });
  });

  it('given no link, should recognize the home folder; a subfolder stays an ordinary ask', async () => {
    expect(await pendingFor('rm -rf /home/me', unlinked)).toMatchObject({ alwaysAsk: 'delete_home' });
    expect((await pendingFor('rm -rf /home/me/proj/build', linked))?.alwaysAsk).toBeUndefined();
  });
});
