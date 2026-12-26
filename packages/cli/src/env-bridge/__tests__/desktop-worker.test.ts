import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type ConnectContext = { stderr: { write: (chunk: string) => unknown } };
type DesktopDeps = { desktop: { isApprovedRootAvailable: () => boolean; onRunning?: (endAll: () => void) => void } };
const captured = vi.hoisted(() => ({ contexts: [] as ConnectContext[], deps: [] as DesktopDeps[] }));
const disk = vi.hoisted(() => ({ identify: vi.fn(), birthtimeNs: undefined as bigint | undefined }));

vi.mock('../exec-runner.js', async (original) => ({ ...await original<typeof import('../exec-runner.js')>(), identifyDesktopFolder: disk.identify }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const statSync = (path: string, options: { bigint: true }) => {
    const found = fs.statSync(path, options);
    if (disk.birthtimeNs !== undefined) found.birthtimeNs = disk.birthtimeNs;
    return found;
  };
  return { ...fs, statSync, default: { ...fs, statSync } };
});

vi.mock('../../commands/env/connect.js', () => ({
  createDesktopEnvConnectHandler: (deps: DesktopDeps) => async (ctx: ConnectContext) => {
    captured.contexts.push(ctx);
    captured.deps.push(deps);
    return 0;
  },
}));

const originalPlatform = process.platform;
const originalSend = process.send;
const originalDisconnect = process.disconnect;
let root = '';

beforeEach(async () => {
  captured.contexts.length = 0;
  captured.deps.length = 0;
  disk.identify.mockReset();
  disk.birthtimeNs = undefined;
  root = await realpath(await mkdtemp(join(tmpdir(), 'pagespace-worker-')));
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  process.send = vi.fn(() => true) as unknown as typeof process.send;
  // A worker that refuses to start leaves its parent; the test runner's own channel must stay.
  process.disconnect = vi.fn();
});

afterEach(async () => {
  process.send = originalSend;
  process.disconnect = originalDisconnect;
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function startWorker(change: Record<string, string> = {}, connects = true) {
  const { runDesktopWorker } = await import('../desktop-worker.js');
  // Hold the worker's process listeners here rather than on the test runner's own process.
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const capture = ((event: string, listener: (...args: unknown[]) => void) => {
    handlers.set(event, listener);
    return process;
  }) as typeof process.once;
  vi.spyOn(process, 'once').mockImplementation(capture);
  runDesktopWorker();
  const info = await stat(root, { bigint: true });
  handlers.get('message')?.({
    host: 'https://pagespace.test', ownerId: 'owner', root, rootDevice: String(info.dev), rootInode: String(info.ino),
    nativeHelper: '/app/native-support', credential: { kind: 'machine', envId: 'env', enrollmentId: 'dsk_env' }, ...change,
  });
  if (connects) await vi.waitFor(() => expect(captured.contexts).toHaveLength(1));
  return handlers;
}

describe('Desktop worker', () => {
  it('ends every command and terminal it started when it exits, even on a crash, so none outlives it under the worker Desktop restarts', async () => {
    const handlers = await startWorker();
    const endAll = vi.fn();
    captured.deps[0].desktop.onRunning?.(endAll);
    expect(handlers.has('exit')).toBe(true);
    handlers.get('exit')?.(1);
    expect(endAll).toHaveBeenCalledTimes(1);
  });

  describe('the approved folder on a volume with an id', () => {
    const VOLUME = '25FDEDF5-0961-4081-A1AB-D55CB7EF736F';
    async function found(change: Record<string, string> = {}) {
      const info = await stat(root, { bigint: true });
      return { device: String(info.dev), inode: String(info.ino), volume: VOLUME, ...change };
    }

    it('is the same one after a remount gave the volume another device number', async () => {
      disk.identify.mockReturnValue(await found());
      await startWorker({ rootVolume: VOLUME, rootDevice: '99' });
      expect(disk.identify).toHaveBeenCalledWith('/app/native-support', root);
      expect(captured.deps[0].desktop.isApprovedRootAvailable()).toBe(true);
    });

    it.each([['another volume', { volume: 'A85F6A53-0000-4000-8000-000000000001' }], ['another folder', { inode: '7' }]])(
      'is not %s, whatever its device number', async (_what, change) => {
        disk.identify.mockReturnValue(await found(change));
        await startWorker({ rootVolume: VOLUME }, false);
        expect(process.send).toHaveBeenCalledWith('folder_unavailable');
        expect(captured.contexts).toHaveLength(0);
      });

    it('is not trusted when it cannot be looked at', async () => {
      disk.identify.mockReturnValue(null);
      await startWorker({ rootVolume: VOLUME }, false);
      expect(process.send).toHaveBeenCalledWith('folder_unavailable');
    });

    it('is looked at once, and again when what is at the path no longer looks the same', async () => {
      disk.identify.mockReturnValue(await found());
      await startWorker({ rootVolume: VOLUME });
      const { isApprovedRootAvailable } = captured.deps[0].desktop;
      expect(isApprovedRootAvailable() && isApprovedRootAvailable()).toBe(true);
      expect(disk.identify).toHaveBeenCalledOnce();

      // Another disk at the same path, given the same device number and inode.
      disk.birthtimeNs = 1n;
      disk.identify.mockReturnValue(await found({ volume: 'A85F6A53-0000-4000-8000-000000000001' }));
      expect(isApprovedRootAvailable()).toBe(false);
      expect(process.send).toHaveBeenCalledWith('folder_unavailable');
    });
  });

  it('writes its connection diagnostics to stderr, where Desktop keeps them in its bridge log, instead of discarding them', async () => {
    await startWorker();

    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    captured.contexts[0].stderr.write('[env connect] connect failed: ECONNREFUSED\n');
    expect(write).toHaveBeenCalledWith('[env connect] connect failed: ECONNREFUSED\n');
  });
});
