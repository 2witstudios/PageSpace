// @vitest-environment node
/**
 * A local terminal across BOTH real ends (M2): the daemon's own sessions
 * (`packages/cli/src/env-bridge/pty-sessions.ts`) running a REAL shell through node-pty, with its own
 * crypto, talking to this WEB process's channel registry
 * (`pty-channels.ts`) with the web's crypto —
 * every frame serialized and decoded by the real codec on the way across.
 *
 * Every other PTY test stands one end in for the other with the shared core.
 * This one is the check that the two implementations agree with each other:
 * the key exchange, the per-direction MACs, the sequence numbers, the chunking
 * and the exit, end to end. Only the grant signature is not exercised here
 * (it has its own tests on both ends); the machine's reply is handed back as
 * the verified result `sendGrant` would return.
 *
 * Skipped where node-pty cannot load (Windows CI, missing prebuild).
 */
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { decodeFrame, encodeFrame, type Frame } from '@pagespace/lib/env-bridge/frame-codec';
import type { MachineResultFrame } from '@pagespace/lib/env-bridge/machine-signatures';
import type { PtyStreamFrame } from '@pagespace/lib/env-bridge/pty-channel';
import type { Grant, NormalizedRequest } from '../../../../../../packages/cli/src/env-bridge/lib-core.js';
import { createEphemeralX25519 as machineEphemeral, envBridgeHkdf as machineHkdf, envBridgeHmac as machineHmac } from '../../../../../../packages/cli/src/env-bridge/crypto.js';
import { createPtySessions, type PtySessions } from '../../../../../../packages/cli/src/env-bridge/pty-sessions.js';
import { loadNodePtyRunner } from '../../../../../../packages/cli/src/env-bridge/pty-runner.js';
import type { CommandResolverDeps } from '../../../../../../packages/cli/src/env-bridge/command-resolver.js';
import { createEphemeralX25519 as webEphemeral, envBridgeHkdf as webHkdf, envBridgeHmac as webHmac } from '../crypto';

vi.mock('@pagespace/lib/logging/logger-config', () => ({ logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } }));
// The registry needs only two values from the bridge client; the real one pulls in the web app's database and socket registry.
vi.mock('../bridge-client', () => ({
  ASK_PENDING_PREFIX: 'ask_pending:',
  EnvBridgeError: class EnvBridgeError extends Error {},
}));

const { PtyChannelRegistry } = await import('../pty-channels');

const ENV = 'env_1';
const PRINCIPAL = { userId: 'owner', sessionId: 'ws_1', conversationId: 'shell:sh_1' };
const LIMITS = { maxFrameBytes: 1 << 20 };
/** A well-formed signature; its verification is the grant layer's, tested on its own. */
const SIG = Buffer.alloc(64).toString('base64');

const resolver: CommandResolverDeps = {
  platform: process.platform,
  env: { ...process.env, SHELL: '/bin/sh' } as Record<string, string>,
  isExecutableFile: (path) => path === '/bin/sh',
  isDirectory: () => true,
  listDir: () => [],
};

/** A frame, across the wire: encoded by one end, decoded by the other. */
function overTheWire(frame: Frame): Frame {
  const decoded = decodeFrame(encodeFrame(frame), LIMITS);
  if (!decoded.ok) throw new Error(`frame did not survive the codec: ${decoded.reason}`);
  return decoded.frame;
}

const runner = process.platform === 'win32' ? null : await loadNodePtyRunner(resolver);

/** Every daemon a test started, so its shells are killed even when an assertion fails before the test ends them. */
const daemons: PtySessions[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) {
    daemon.killAll();
    await vi.waitFor(() => expect(daemon.liveCount()).toBe(0));
  }
});

function connect(options: { tamperMachineFrame?: (frame: Frame) => Frame } = {}) {
  const events: string[] = [];
  const output: Buffer[] = [];
  const machineDrops: string[] = [];

  // The machine's socket as the web process holds it: what the web sends, the daemon handles.
  const machineSocket = {
    readyState: 1,
    send: (raw: string) => {
      const decoded = decodeFrame(raw, LIMITS);
      if (!decoded.ok) throw new Error(`web sent an undecodable frame: ${decoded.reason}`);
      void daemon.handle(decoded.frame as Extract<PtyStreamFrame, { type: 'pty_input' | 'pty_resize' | 'pty_kill' }>).then((dropped) => {
        if (dropped !== null) machineDrops.push(dropped);
      });
    },
  } as unknown as WebSocket;

  let starts: Array<() => void> = [];
  const registry = new PtyChannelRegistry({
    client: {
      // The daemon's `pty_open` case, minus the signature checks: open the session, answer `pty_opened`, start the shell after the reply is sent.
      sendGrant: async ({ frame }) => {
        if (frame.type !== 'grant_pty_open') throw new Error('expected a pty open');
        const grant: Grant = { grantId: 'grant_1', envId: ENV, principal: PRINCIPAL, op: 'pty_open', argsHash: 'h', iat: 1, exp: 2, nonce: 'n' };
        const request: NormalizedRequest = { op: 'pty_open', ...(frame.command !== undefined && { cmd: frame.command }), args: frame.args ?? [], cwd: process.cwd(), paths: [], env: {}, timeoutMs: 1000, maxBytes: 1000, clamped: false };
        const opened = daemon.open({ grant, request, cols: frame.cols, rows: frame.rows, serverEphPub: frame.ephPub });
        if (!opened.ok) return { type: 'grant_denied', grantId: grant.grantId, reason: opened.reason, sig: SIG } as MachineResultFrame;
        starts.push(opened.start);
        return overTheWire({ type: 'pty_opened', grantId: grant.grantId, sessionId: opened.sessionId, ephPub: opened.ephPub, sig: SIG } as Frame) as MachineResultFrame;
      },
    },
    getAuthorizedConnection: () => machineSocket,
    newEphemeral: webEphemeral,
    hkdf: webHkdf,
    hmac: webHmac,
    now: Date.now,
  });

  const daemon: PtySessions = createPtySessions({
    runner: runner!,
    hkdf: machineHkdf,
    hmac: machineHmac,
    newEphemeral: machineEphemeral,
    newSessionId: () => 'pty_1',
    push: (frame) => {
      const arrived = overTheWire(options.tamperMachineFrame ? options.tamperMachineFrame(frame) : frame);
      registry.handleMachineFrame(machineSocket, arrived as Extract<PtyStreamFrame, { type: 'pty_data' | 'pty_exit' }>);
    },
    // The in-memory "socket" here never queues, so flow control never engages.
    backlog: () => 0,
    audit: { record: async () => undefined },
    log: () => undefined,
  });
  daemons.push(daemon);

  const exited = new Promise<{ code: number | null; reason: string }>((resolve) => {
    void registry
      .open({
        envId: ENV,
        principal: PRINCIPAL,
        cols: 80,
        rows: 24,
        command: '/bin/sh',
        listener: {
          onPending: () => void events.push('pending'),
          onOpened: () => void events.push('opened'),
          onData: (bytes) => void output.push(bytes),
          onExit: (code, reason) => { events.push(`exit:${reason}`); resolve({ code, reason }); },
        },
      })
      .then(() => {
        for (const start of starts) start();
        starts = [];
      });
  });

  const text = () => Buffer.concat(output).toString('utf8');
  const waitFor = async (pattern: RegExp) => {
    for (let i = 0; i < 600 && !pattern.test(text()); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    return text();
  };
  return { registry, daemon, events, text, waitFor, exited, machineDrops };
}

describe.skipIf(runner === null)('a local terminal, web registry ↔ daemon, over a real shell', () => {
  it('given keystrokes typed on the web end, should run them in the shell and bring the output and the exit status back', async () => {
    const t = connect();
    await vi.waitFor(() => expect(t.events).toEqual(['opened']));
    const sessionId = 'pty_1';

    t.registry.write(sessionId, Buffer.from('echo "sum:$((40 + 2))"\n'));
    expect(await t.waitFor(/sum:42/)).toMatch(/sum:42/);

    t.registry.resize(sessionId, 120, 40);
    t.registry.write(sessionId, Buffer.from('stty size\n'));
    expect(await t.waitFor(/40 120/)).toMatch(/40 120/);

    t.registry.write(sessionId, Buffer.from('exit 3\n'));
    expect(await t.exited).toEqual({ code: 3, reason: 'exited' });
    expect({ machineDrops: t.machineDrops, live: t.daemon.liveCount(), webLive: t.registry.liveCount() }).toEqual({ machineDrops: [], live: 0, webLive: 0 });
  });

  it('given input larger than one frame, should arrive whole and in order', { timeout: 20_000 }, async () => {
    const t = connect();
    await vi.waitFor(() => expect(t.events).toEqual(['opened']));
    // Three frames' worth: the web end chunks it, the machine must reassemble it in sequence. Raw mode, so the
    // terminal's own line editing (which mangles a huge paste on macOS) is out of the way and every byte counts.
    const payload = Buffer.from(Array.from({ length: 2500 }, (_, i) => `${String(i).padStart(4, '0')}${'x'.repeat(59)}\n`).join(''));
    t.registry.write('pty_1', Buffer.from(`stty raw -echo; echo ready; head -c ${payload.length} | cksum | sed 's/^/sum:/'\n`));
    await t.waitFor(/\nready/);
    t.registry.write('pty_1', payload);
    const expected = execFileSync('cksum', { input: payload }).toString().trim().replace(/\s+/g, ' ');
    expect((await t.waitFor(/sum:\d+\s+\d+/)).match(/sum:(\d+\s+\d+)/)?.[1]?.replace(/\s+/g, ' ')).toBe(expected);
    t.registry.close('pty_1');
    expect(await t.exited).toEqual({ code: null, reason: 'closed' });
    await vi.waitFor(() => expect(t.daemon.liveCount()).toBe(0));
    expect(t.machineDrops).toEqual([]);
  });

  it('given a machine frame altered on the way, should end the terminal and kill the shell on the machine', async () => {
    let tampered = false;
    const t = connect({
      tamperMachineFrame: (frame) => {
        if (tampered || frame.type !== 'pty_data') return frame;
        tampered = true;
        return { ...frame, dataB64: Buffer.from('rm -rf ~').toString('base64') } as Frame;
      },
    });
    expect(await t.exited).toEqual({ code: null, reason: 'channel_error' });
    await vi.waitFor(() => expect(t.daemon.liveCount()).toBe(0));
    expect(t.text()).not.toMatch(/rm -rf/);
  });
});
