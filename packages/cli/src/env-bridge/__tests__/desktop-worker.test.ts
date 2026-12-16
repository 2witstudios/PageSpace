import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type ConnectContext = { stderr: { write: (chunk: string) => unknown } };
const captured = vi.hoisted(() => ({ contexts: [] as ConnectContext[] }));

vi.mock('../../commands/env/connect.js', () => ({
  createDesktopEnvConnectHandler: () => async (ctx: ConnectContext) => {
    captured.contexts.push(ctx);
    return 0;
  },
}));

const originalPlatform = process.platform;
const originalSend = process.send;
let root = '';

beforeEach(async () => {
  captured.contexts.length = 0;
  root = await realpath(await mkdtemp(join(tmpdir(), 'pagespace-worker-')));
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  process.send = vi.fn(() => true) as unknown as typeof process.send;
});

afterEach(async () => {
  process.send = originalSend;
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('Desktop worker', () => {
  it('writes its connection diagnostics to stderr, where Desktop keeps them in its bridge log, instead of discarding them', async () => {
    const { runDesktopWorker } = await import('../desktop-worker.js');
    // Hold the worker's process listeners here rather than on the test runner's own process.
    const handlers = new Map<string, (...args: unknown[]) => void>();
    vi.spyOn(process, 'once').mockImplementation(((event: string, listener: (...args: unknown[]) => void) => {
      handlers.set(event, listener);
      return process;
    }) as typeof process.once);
    runDesktopWorker();
    const info = await stat(root, { bigint: true });
    handlers.get('message')?.({
      host: 'https://pagespace.test', ownerId: 'owner', root, rootDevice: String(info.dev), rootInode: String(info.ino),
      nativeHelper: '/app/native-support', credential: { kind: 'machine', envId: 'env', enrollmentId: 'dsk_env' },
    });
    await vi.waitFor(() => expect(captured.contexts).toHaveLength(1));

    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    captured.contexts[0].stderr.write('[env connect] connect failed: ECONNREFUSED\n');
    expect(write).toHaveBeenCalledWith('[env connect] connect failed: ECONNREFUSED\n');
  });
});
