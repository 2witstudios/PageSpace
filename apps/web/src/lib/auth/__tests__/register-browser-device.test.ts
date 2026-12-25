import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.hoisted(() => vi.fn());
vi.mock('../auth-fetch', () => ({ post }));
vi.mock('@/lib/capacitor-bridge', () => ({ isCapacitorApp: () => false }));

/** The browser's lock, shared by its tabs. */
function fakeLocks() {
  let last: Promise<unknown> = Promise.resolve();
  return {
    request: vi.fn(<T>(_name: string, { signal }: { signal: AbortSignal }, work: () => Promise<T>): Promise<T> => {
      const aborted = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('', 'AbortError'))));
      let gaveUp = false;
      const turn = last.then(() => (gaveUp ? undefined as never : work()));
      last = turn.catch(() => undefined);
      return Promise.race([turn, aborted.catch((error: unknown) => { gaveUp = true; throw error; })]);
    }),
  };
}
/** A tab has its own modules, and shares storage and locks with the others. */
async function tab() {
  vi.resetModules();
  const [{ registerBrowserDevice }, { withDeviceTokenLock, LOCK_WAIT_MS }] = [await import('../register-browser-device'), await import('../device-token-lock')];
  return { registerBrowserDevice, withDeviceTokenLock, LOCK_WAIT_MS };
}
const useLocks = (locks: unknown) => Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });

/** The server's token for this browser: each request replaces the one before. */
let serverToken: string | null;
beforeEach(() => {
  localStorage.clear();
  serverToken = null;
  let count = 0;
  post.mockReset().mockImplementation(async () => {
    count += 1;
    const deviceToken = `T${count}`;
    serverToken = deviceToken;
    // Long enough for another tab to ask as well: the first answer is then out of date as it arrives.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { deviceToken, deviceId: 'dev-1' };
  });
});
afterEach(() => { vi.useRealTimers(); useLocks(undefined); });

describe('registering this browser', () => {
  it('lets one of two tabs register, and both go on with the token the server knows', async () => {
    useLocks(fakeLocks());
    const [a, b] = [await tab(), await tab()];
    await Promise.all([a.registerBrowserDevice({ hasJustSignedIn: false }), b.registerBrowserDevice({ hasJustSignedIn: false })]);
    expect(localStorage.getItem('deviceToken')).toBe(serverToken);
    expect(post).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('browser_device_id')).toBe('dev-1');
  });

  it('works where there are no Web Locks', async () => {
    useLocks(undefined);
    await (await tab()).registerBrowserDevice({ hasJustSignedIn: false });
    expect(localStorage.getItem('deviceToken')).toBe('T1');
  });

  it('asks nothing for someone who signed out while it waited', async () => {
    useLocks(fakeLocks());
    await (await tab()).registerBrowserDevice({ hasJustSignedIn: false, isStillWanted: () => false });
    expect(post).not.toHaveBeenCalled();
  });
});

describe('the lock on the device token', () => {
  it('has a refresh wait for another tab that registers', async () => {
    useLocks(fakeLocks());
    const [a, b] = [await tab(), await tab()];
    const registering = a.registerBrowserDevice({ hasJustSignedIn: false });
    await vi.waitFor(() => expect(post).toHaveBeenCalled());
    expect(await b.withDeviceTokenLock('refresh', async () => localStorage.getItem('deviceToken'))).toBe('T1');
    await registering;
  });

  it('lets through a refresh that registering in the same tab asked for', async () => {
    useLocks(fakeLocks());
    const { withDeviceTokenLock } = await tab();
    expect(await withDeviceTokenLock('replace', () => withDeviceTokenLock('refresh', async () => 'refreshed'))).toBe('refreshed');
  });

  it('lets through a refresh that was waiting in this tab as its registration gets its turn', async () => {
    useLocks(fakeLocks());
    const [other, own] = [await tab(), await tab()];
    let release = () => {};
    void other.withDeviceTokenLock('refresh', () => new Promise<void>((resolve) => { release = resolve; }));
    const refreshed = vi.fn(async () => 'refreshed');
    // Its own 401 joins the refresh that is under way already.
    const registering = own.withDeviceTokenLock('replace', async () => refreshing);
    const refreshing: Promise<string> = own.withDeviceTokenLock('refresh', refreshed);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(refreshed).not.toHaveBeenCalled();

    release();
    expect(await registering).toBe('refreshed');
    expect(refreshed).toHaveBeenCalledTimes(1);
  }, 2_000);

  it('is waited for only so long', async () => {
    vi.useFakeTimers();
    useLocks(fakeLocks());
    const [a, b] = [await tab(), await tab()];
    void a.withDeviceTokenLock('replace', () => new Promise(() => undefined));
    const work = vi.fn(async () => 'done');
    const waiting = b.withDeviceTokenLock('refresh', work);
    await vi.advanceTimersByTimeAsync(b.LOCK_WAIT_MS - 1);
    expect(work).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toBe('done');
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('passes on what the work throws, without running it again', async () => {
    useLocks(fakeLocks());
    const work = vi.fn().mockRejectedValue(new Error('offline'));
    await expect((await tab()).withDeviceTokenLock('refresh', work)).rejects.toThrow('offline');
    expect(work).toHaveBeenCalledTimes(1);
  });
});
