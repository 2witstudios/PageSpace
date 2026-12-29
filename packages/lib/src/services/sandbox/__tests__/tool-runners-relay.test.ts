/**
 * ADR 0012 — `runBashInSandbox` with `relay`: the command runs under the guest
 * stub on the sandbox's duplex exec, each script request goes through the
 * injected `forward`, and the result carries the command's output plus a
 * per-account summary (never a response body). A substrate without a duplex
 * exec refuses the relay outright; nothing weaker is tried.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { runBashInSandbox, type SandboxActorContext, type SandboxRunDeps } from '../tool-runners';
import type { DuplexExec, DuplexExecArgs, ExecutableSandbox } from '../sandbox-client/types';
import type { CodeExecutionAuditInput } from '../audit';
import { SANDBOX_ROOT } from '../sandbox-paths';
import { SANDBOX_TIMEOUT_MS } from '../execution-policy';
import { RELAY_GUEST_STUB } from '../../../agent-accounts/script-relay/guest-stub';
import type { HttpRequestToolResult } from '../../../agent-accounts/to-http-request-tool-result';
import type { RelayRequest } from '../../../agent-accounts/script-relay/decide-relay-request';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const ctx: SandboxActorContext = { userId: 'u1', tenantId: 't1', conversationId: 'c1', actorEmail: 'u1@example.com', tier: 'pro' };

/** A duplex exec that plays a scripted guest: frames are emitted once the runner has attached. */
function scriptedDuplex(frames: readonly unknown[], { exitCode }: { exitCode?: number } = {}) {
  const events = new EventEmitter();
  const written: string[] = [];
  const opened: DuplexExecArgs[] = [];
  let killed = false;
  const open = (args: DuplexExecArgs): DuplexExec => {
    opened.push(args);
    setTimeout(async () => {
      for (const frame of frames) {
        events.emit('stdout', Buffer.from(`${JSON.stringify(frame)}\n`));
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (exitCode !== undefined) events.emit('exit', exitCode);
    }, 0);
    return {
      write: (data) => void written.push(data),
      onStdout: (listener) => void events.on('stdout', listener),
      onStderr: (listener) => void events.on('stderr', listener),
      onExit: (listener) => void events.on('exit', listener),
      onError: (listener) => void events.on('error', listener),
      kill: () => {
        killed = true;
      },
    };
  };
  return { open, written, opened, isKilled: () => killed };
}

function harness(sandboxOver: Partial<ExecutableSandbox>) {
  const audits: CodeExecutionAuditInput[] = [];
  const sandbox: ExecutableSandbox = {
    sandboxId: 'sbx-1',
    spriteInstanceId: null,
    runCommand: vi.fn(async () => ({ exitCode: 0, stdout: 'batch path', stderr: '' })),
    writeFiles: async () => {},
    readFileToBuffer: async () => null,
    createCheckpoint: async () => {},
    ...sandboxOver,
  };
  const deps: SandboxRunDeps = {
    isEnabled: () => true,
    acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' }),
    reconnect: async () => sandbox,
    quota: { acquireSlot: () => true, releaseSlot: () => {} },
    buildEnv: () => ({ NODE_ENV: 'test' }),
    audit: async (input) => void audits.push(input),
    now: () => NOW,
  };
  return { deps, audits, sandbox };
}

const ok = (accountId: string): HttpRequestToolResult => ({ ok: true, accountId, status: 200, headers: {}, body: '{"secret":"response body"}', bodyOmitted: null, truncated: false, redacted: false });
const b64 = (text: string) => Buffer.from(text).toString('base64');

describe('runBashInSandbox with an account relay', () => {
  it('given a relay-capable sandbox, should run the command under the guest stub, forward the script’s request and report a body-free summary', async () => {
    const guest = scriptedDuplex([
      { t: 'req', id: 1, body: JSON.stringify({ accountId: 'acct_1', method: 'GET', url: 'https://api.example.com/items' }) },
      { t: 'out', d: b64('3 items\n') },
      { t: 'exit', code: 0 },
    ]);
    const { deps, audits, sandbox } = harness({ openDuplexExec: guest.open });
    const forward = vi.fn(async (request: RelayRequest) => ok(request.accountId));
    const result = await runBashInSandbox({ command: 'python3 fetch.py', cwd: 'app', ctx, deps, relay: { accountIds: ['acct_1'], forward } });

    expect(guest.opened).toEqual([{ cmd: 'python3', args: ['-u', '-c', RELAY_GUEST_STUB, 'python3 fetch.py'], cwd: `${SANDBOX_ROOT}/app`, env: { NODE_ENV: 'test' }, timeoutMs: SANDBOX_TIMEOUT_MS }]);
    expect(forward.mock.calls).toEqual([[{ accountId: 'acct_1', method: 'GET', url: 'https://api.example.com/items', headers: {}, body: '' }]]);
    expect(result).toEqual({
      success: true,
      stdout: '3 items\n',
      stderr: '',
      exitCode: 0,
      truncated: false,
      accounts: { requests: 1, byAccount: [{ accountId: 'acct_1', succeeded: 1, failed: {} }], approvalsRequired: [] },
    });
    expect(JSON.stringify(result)).not.toContain('response body');
    expect(sandbox.runCommand).not.toHaveBeenCalled();
    expect(audits).toMatchObject([{ profile: 'account-relay', exitCode: 0, code: expect.stringContaining('python3 fetch.py') }]);
  });

  it('given any mix of requests, should write into the guest nothing but answer frames carrying exactly the relay results', async () => {
    const guest = scriptedDuplex([
      { t: 'req', id: 1, body: JSON.stringify({ accountId: 'acct_1', method: 'GET', url: 'https://api.example.com/items' }) },
      { t: 'req', id: 2, body: JSON.stringify({ accountId: 'acct_2', method: 'GET', url: 'https://api.example.com/items' }) },
      { t: 'req', id: 3, body: 'not json' },
      { t: 'exit', code: 0 },
    ]);
    const { deps } = harness({ openDuplexExec: guest.open });
    const forward = vi.fn(async (request: RelayRequest) => ok(request.accountId));
    await runBashInSandbox({ command: 'python3 fetch.py', ctx, deps, relay: { accountIds: ['acct_1'], forward } });

    const frames = guest.written.map((line) => JSON.parse(line) as { t: string; id: number; body: string });
    const actual = frames.map((frame) => ({ t: frame.t, id: frame.id, body: JSON.parse(frame.body) as { ok: boolean; error?: string } })).sort((a, b) => a.id - b.id);
    expect(actual).toMatchObject([
      { t: 'res', id: 1, body: ok('acct_1') },
      { t: 'res', id: 2, body: { ok: false, error: 'relay_account_not_declared' } },
      { t: 'res', id: 3, body: { ok: false, error: 'relay_bad_request' } },
    ]);
    expect(forward).toHaveBeenCalledTimes(1);
    expect(guest.written.every((line) => line.endsWith('\n') && line.indexOf('\n') === line.length - 1)).toBe(true);
  });

  it('given a sandbox without a duplex exec, should refuse the relay and run nothing', async () => {
    const { deps, sandbox } = harness({});
    const forward = vi.fn();
    const result = await runBashInSandbox({ command: 'python3 fetch.py', ctx, deps, relay: { accountIds: ['acct_1'], forward } });
    expect(result).toMatchObject({ success: false, reason: 'account_relay_unavailable' });
    expect(sandbox.runCommand).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it('given a guest that never speaks the relay protocol (no python3), should refuse as relay unavailable rather than report the command ran', async () => {
    const guest = scriptedDuplex([], { exitCode: 127 });
    const { deps } = harness({ openDuplexExec: guest.open });
    const result = await runBashInSandbox({ command: 'python3 fetch.py', ctx, deps, relay: { accountIds: ['acct_1'], forward: vi.fn() } });
    expect(result).toMatchObject({ success: false, reason: 'account_relay_unavailable' });
  });

  it('given a run that times out after relaying a request, should report the timeout together with what was already sent', async () => {
    const guest = scriptedDuplex([{ t: 'req', id: 1, body: JSON.stringify({ accountId: 'acct_1', method: 'GET', url: 'https://api.example.com/items' }) }]);
    const { deps } = harness({ openDuplexExec: guest.open });
    const result = await runBashInSandbox({ command: 'sleep 999', timeoutMs: 200, ctx, deps, relay: { accountIds: ['acct_1'], forward: async (request) => ok(request.accountId) } });
    expect(result).toMatchObject({ success: false, reason: 'execution_timeout', accounts: { requests: 1 } });
    expect(guest.isKilled()).toBe(true);
  });

  it.each([
    [true, 1, 0],
    [false, 0, 1],
  ])('given a silent script cut at its time limit with its connection opened: %s, should settle %i and release %i', async (started, settled, released) => {
    const guest = scriptedDuplex([]);
    const { deps } = harness({ openDuplexExec: (args) => ({ ...guest.open(args), started: () => started }) });
    const trackUsage = vi.fn(async () => ({ persisted: true, creditsSettled: true }));
    const releaseHold = vi.fn(async () => {});
    deps.billing = {
      resolveCharge: async ({ ownerId }) => ({ kind: 'user', userId: ownerId }),
      gate: async () => ({ allowed: true, holdId: 'hold-1' }),
      trackUsage,
      releaseHold,
    };
    deps.resolveBillingSession = async () => ({ workspaceId: 'ws-1', driveId: 'd1', ownerId: 'owner-42' });
    const result = await runBashInSandbox({ command: 'sleep 999', timeoutMs: 20, ctx, deps, relay: { accountIds: ['acct_1'], forward: async (request) => ok(request.accountId) } });
    expect(result).toMatchObject({ success: false, reason: 'execution_timeout' });
    expect(trackUsage).toHaveBeenCalledTimes(settled);
    expect(releaseHold).toHaveBeenCalledTimes(released);
  });
});
