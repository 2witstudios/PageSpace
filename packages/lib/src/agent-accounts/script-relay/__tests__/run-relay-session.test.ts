/**
 * ADR 0012 — `runRelaySession` against a fake exec channel: frames in, answers
 * out, every guest byte hostile. The authority is the injected `forward`; this
 * proves what reaches it, what the script gets back, and how the run ends.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { HttpRequestToolResult } from '../../to-http-request-tool-result';
import { relayWindowMs, RELAY_EXIT_GRACE_MS, RELAY_MAX_REQUEST_FRAMES, RELAY_MAX_WINDOW_MS, runRelaySession, type DuplexExec } from '../run-relay-session';
import type { RelayRequest } from '../decide-relay-request';

class FakeExec implements DuplexExec {
  readonly written: string[] = [];
  readonly events = new EventEmitter();
  killed = false;
  write(data: string) {
    this.written.push(data);
  }
  onStdout(listener: (chunk: Buffer) => void) {
    this.events.on('stdout', listener);
  }
  onStderr(listener: (chunk: Buffer) => void) {
    this.events.on('stderr', listener);
  }
  onExit(listener: (code: number) => void) {
    this.events.on('exit', listener);
  }
  onError(listener: (error: unknown) => void) {
    this.events.on('error', listener);
  }
  kill() {
    this.killed = true;
  }
  frame(value: unknown) {
    this.events.emit('stdout', Buffer.from(`${JSON.stringify(value)}\n`));
  }
  answers() {
    return this.written.map((line) => JSON.parse(line) as { t: string; id: number; body: string }).map((frame) => ({ id: frame.id, body: JSON.parse(frame.body) as unknown }));
  }
}

const b64 = (text: string) => Buffer.from(text).toString('base64');
const okResult = (accountId: string): HttpRequestToolResult => ({ ok: true, accountId, status: 200, headers: {}, body: '{"n":1}', bodyOmitted: null, truncated: false, redacted: false });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('runRelaySession', () => {
  it('given output frames and an exit frame, should return the command output and exit code and stop the guest', async () => {
    const exec = new FakeExec();
    const running = runRelaySession({ exec, declaredAccountIds: ['a'], forward: vi.fn(), timeoutMs: 1_000, maxOutputBytes: 1_000 });
    exec.frame({ t: 'out', d: b64('hello\n') });
    exec.frame({ t: 'err', d: b64('warn\n') });
    exec.frame({ t: 'exit', code: 2 });
    const actual = await running;
    expect({ ...actual, killed: exec.killed }).toEqual({ outcome: 'exited', exitCode: 2, stdout: 'hello\n', stderr: 'warn\n', truncated: false, requests: [], relayNeverStarted: false, killed: false });
  });

  it('given a guest that says it finished and stays, should stop it a moment later', async () => {
    vi.useFakeTimers();
    try {
      const exec = new FakeExec();
      const running = runRelaySession({ exec, declaredAccountIds: ['a'], forward: vi.fn(), timeoutMs: 1_000, maxOutputBytes: 1_000 });
      exec.frame({ t: 'exit', code: 0 });
      await running;
      vi.advanceTimersByTime(RELAY_EXIT_GRACE_MS - 1);
      expect(exec.killed).toBe(false);
      vi.advanceTimersByTime(1);
      expect(exec.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('given a request for a declared account, should forward exactly that request and write the http_request result back to the script', async () => {
    const exec = new FakeExec();
    const forward = vi.fn(async (request: RelayRequest) => okResult(request.accountId));
    const running = runRelaySession({ exec, declaredAccountIds: ['a'], forward, timeoutMs: 1_000, maxOutputBytes: 1_000 });
    exec.frame({ t: 'req', id: 1, body: JSON.stringify({ accountId: 'a', method: 'GET', url: 'https://api.example.com/x' }) });
    await tick();
    exec.frame({ t: 'exit', code: 0 });
    const actual = await running;
    expect(forward.mock.calls).toEqual([[{ accountId: 'a', method: 'GET', url: 'https://api.example.com/x', headers: {}, body: '' }]]);
    expect(exec.answers()).toEqual([{ id: 1, body: okResult('a') }]);
    expect(actual.requests).toEqual([{ accountId: 'a', method: 'GET', url: 'https://api.example.com/x', result: okResult('a') }]);
  });

  it('given a request for an undeclared account, should answer with a refusal and never forward it', async () => {
    const exec = new FakeExec();
    const forward = vi.fn();
    const running = runRelaySession({ exec, declaredAccountIds: ['a'], forward, timeoutMs: 1_000, maxOutputBytes: 1_000 });
    exec.frame({ t: 'req', id: 1, body: JSON.stringify({ accountId: 'b', method: 'GET', url: 'https://api.example.com/x' }) });
    exec.frame({ t: 'exit', code: 0 });
    await running;
    const actual = { forwarded: forward.mock.calls.length, answer: exec.answers()[0] };
    expect(actual).toMatchObject({ forwarded: 0, answer: { id: 1, body: { ok: false, accountId: 'b', error: 'relay_account_not_declared' } } });
  });

  it('given a forward that throws, should answer plane_unavailable rather than leave the script waiting', async () => {
    const exec = new FakeExec();
    const running = runRelaySession({ exec, declaredAccountIds: ['a'], forward: async () => Promise.reject(new Error('down')), timeoutMs: 1_000, maxOutputBytes: 1_000 });
    exec.frame({ t: 'req', id: 3, body: JSON.stringify({ accountId: 'a', method: 'GET', url: 'https://api.example.com/x' }) });
    await tick();
    exec.frame({ t: 'exit', code: 1 });
    await running;
    expect(exec.answers()).toMatchObject([{ id: 3, body: { ok: false, error: 'plane_unavailable' } }]);
  });

  it('given more concurrent requests than the in-flight cap, should never forward more than the cap at once', async () => {
    const exec = new FakeExec();
    let active = 0;
    let peak = 0;
    const forward = async (request: RelayRequest) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return okResult(request.accountId);
    };
    const running = runRelaySession({ exec, declaredAccountIds: ['a'], forward, timeoutMs: 2_000, maxOutputBytes: 1_000, maxInFlight: 2 });
    for (let id = 1; id <= 6; id += 1) exec.frame({ t: 'req', id, body: JSON.stringify({ accountId: 'a', method: 'GET', url: 'https://api.example.com/x' }) });
    await new Promise((resolve) => setTimeout(resolve, 60));
    exec.frame({ t: 'exit', code: 0 });
    const result = await running;
    expect({ peak, answered: exec.answers().length, recorded: result.requests.length }).toEqual({ peak: 2, answered: 6, recorded: 6 });
  });

  it('given lines that are not frames, should keep them as output and act on none of them', async () => {
    const exec = new FakeExec();
    const forward = vi.fn();
    const running = runRelaySession({ exec, declaredAccountIds: ['a'], forward, timeoutMs: 1_000, maxOutputBytes: 1_000 });
    exec.events.emit('stdout', Buffer.from('Traceback: boom\n{"t":"req","id":"1","body":"x"}\n'));
    exec.events.emit('exit', 1);
    const actual = await running;
    expect({ stdout: actual.stdout, forwarded: forward.mock.calls.length, neverStarted: actual.relayNeverStarted, exitCode: actual.exitCode }).toEqual({
      stdout: 'Traceback: boom\n{"t":"req","id":"1","body":"x"}\n',
      forwarded: 0,
      neverStarted: true,
      exitCode: 1,
    });
  });

  it('given a guest that never speaks the protocol and exits 127 (no python3), should report the relay never started', async () => {
    const exec = new FakeExec();
    const running = runRelaySession({ exec, declaredAccountIds: ['a'], forward: vi.fn(), timeoutMs: 1_000, maxOutputBytes: 1_000 });
    exec.events.emit('stderr', Buffer.from('sh: python3: not found\n'));
    exec.events.emit('exit', 127);
    const actual = await running;
    expect({ neverStarted: actual.relayNeverStarted, exitCode: actual.exitCode, stderr: actual.stderr }).toEqual({ neverStarted: true, exitCode: 127, stderr: 'sh: python3: not found\n' });
  });

  it('given a line longer than the frame cap, should end the run as a protocol violation and stop the guest', async () => {
    const exec = new FakeExec();
    const running = runRelaySession({ exec, declaredAccountIds: ['a'], forward: vi.fn(), timeoutMs: 1_000, maxOutputBytes: 1_000, maxFrameBytes: 16 });
    exec.events.emit('stdout', Buffer.from('x'.repeat(64)));
    const actual = await running;
    expect({ outcome: actual.outcome, killed: exec.killed }).toEqual({ outcome: 'protocol_violation', killed: true });
  });

  it('given a guest that never exits, should end the run at the timeout and stop the guest', async () => {
    const exec = new FakeExec();
    const actual = await runRelaySession({ exec, declaredAccountIds: ['a'], forward: vi.fn(), timeoutMs: 20, maxOutputBytes: 1_000 });
    expect({ outcome: actual.outcome, exitCode: actual.exitCode, killed: exec.killed }).toEqual({ outcome: 'timeout', exitCode: null, killed: true });
  });

  it('given output past the cap, should keep the first bytes and flag the run truncated', async () => {
    const exec = new FakeExec();
    const running = runRelaySession({ exec, declaredAccountIds: ['a'], forward: vi.fn(), timeoutMs: 1_000, maxOutputBytes: 4 });
    exec.frame({ t: 'out', d: b64('abcdef') });
    exec.frame({ t: 'exit', code: 0 });
    const actual = await running;
    expect({ stdout: actual.stdout, truncated: actual.truncated }).toEqual({ stdout: 'abcd', truncated: true });
  });

  it('given a transport error, should end the run as a transport error', async () => {
    const exec = new FakeExec();
    const running = runRelaySession({ exec, declaredAccountIds: ['a'], forward: vi.fn(), timeoutMs: 1_000, maxOutputBytes: 1_000 });
    exec.events.emit('error', new Error('socket closed'));
    expect((await running).outcome).toBe('transport_error');
  });
});

describe('runRelaySession hardening (review #3159)', () => {
  it('given a request frame in the same chunk after an exit frame, should never forward it', async () => {
    const exec = new FakeExec();
    const forward = vi.fn(async (request: RelayRequest) => okResult(request.accountId));
    const running = runRelaySession({ exec, declaredAccountIds: ['a'], forward, timeoutMs: 1_000, maxOutputBytes: 1_000 });
    const req = { t: 'req', id: 1, body: JSON.stringify({ accountId: 'a', method: 'GET', url: 'https://api.example.com/x' }) };
    exec.events.emit('stdout', Buffer.from(`${JSON.stringify({ t: 'exit', code: 0 })}\n${JSON.stringify(req)}\n`));
    const actual = await running;
    expect({ forwarded: forward.mock.calls.length, requests: actual.requests }).toEqual({ forwarded: 0, requests: [] });
  });

  it('given a flood of empty output frames, should retain nothing for them', async () => {
    const exec = new FakeExec();
    const running = runRelaySession({ exec, declaredAccountIds: ['a'], forward: vi.fn(), timeoutMs: 1_000, maxOutputBytes: 1_000 });
    const chunk = `${JSON.stringify({ t: 'out', d: '' })}\n`.repeat(10_000);
    exec.events.emit('stdout', Buffer.from(chunk));
    exec.frame({ t: 'out', d: b64('real\n') });
    exec.frame({ t: 'exit', code: 0 });
    const actual = await running;
    expect({ stdout: actual.stdout, truncated: actual.truncated }).toEqual({ stdout: 'real\n', truncated: false });
  });

  it('given more request frames than the per-run frame budget, refused ones included, should end the run and keep at most the budget in records', async () => {
    const exec = new FakeExec();
    const forward = vi.fn();
    const running = runRelaySession({ exec, declaredAccountIds: ['a'], forward, timeoutMs: 5_000, maxOutputBytes: 1_000 });
    const lines = Array.from({ length: RELAY_MAX_REQUEST_FRAMES + 50 }, (_, index) => `${JSON.stringify({ t: 'req', id: index + 1, body: JSON.stringify({ accountId: `x${index}`, method: 'GET', url: 'https://api.example.com/x' }) })}\n`);
    exec.events.emit('stdout', Buffer.from(lines.join('')));
    const actual = await running;
    expect({ outcome: actual.outcome, records: actual.requests.length, forwarded: forward.mock.calls.length, killed: exec.killed }).toEqual({ outcome: 'protocol_violation', records: RELAY_MAX_REQUEST_FRAMES, forwarded: 0, killed: true });
  });
});

describe('relayWindowMs', () => {
  it('given any requested window, should clamp it to [1 ms, the 200 s bash maximum]', () => {
    const actual = [5_000, 0, -10, 10_000_000, Number.POSITIVE_INFINITY, Number.NaN].map(relayWindowMs);
    expect(actual).toEqual([5_000, 1, 1, RELAY_MAX_WINDOW_MS, RELAY_MAX_WINDOW_MS, RELAY_MAX_WINDOW_MS]);
  });
});
