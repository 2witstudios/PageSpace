import { afterEach, describe, it, expect, vi } from 'vitest';
import { landSignedIn, LANDING_ATTEMPT_KEY, LANDING_ATTEMPT_TTL_MS } from '../land-signed-in';

const memoryStorage = () => {
  const items = new Map<string, string>();
  return {
    getItem: vi.fn((key: string) => items.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => void items.set(key, value)),
    removeItem: vi.fn((key: string) => void items.delete(key)),
  };
};

const setup = (href = 'https://pagespace.test/auth/signin') => ({
  router: { push: vi.fn(), replace: vi.fn() },
  location: { href, assign: vi.fn(), replace: vi.fn() },
  windowHistory: { state: { tree: 1 }, replaceState: vi.fn() },
  storage: memoryStorage(),
  now: () => 1_000_000,
});

describe('landSignedIn', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('given a browser, should replace with a full page load so the middleware can forward it', () => {
    const { router, location } = setup();
    landSignedIn('/dashboard', { router, location, nativeShell: false });
    expect(location.replace).toHaveBeenCalledWith('/dashboard');
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('given a browser and push history, should assign with a full page load', () => {
    const { router, location } = setup();
    landSignedIn('/dashboard/drive1', { router, location, nativeShell: false, history: 'push' });
    expect(location.assign).toHaveBeenCalledWith('/dashboard/drive1');
    expect(router.push).not.toHaveBeenCalled();
  });

  it('given the desktop shell, should load the page in full, so it reaches Imago too (IMX-2.1)', () => {
    vi.stubGlobal('window', { electron: { isDesktop: true } });
    vi.stubGlobal('navigator', { userAgent: 'PageSpace/1.0.32 Electron/33.3.1' });
    const { router, location } = setup();
    landSignedIn('/dashboard', { router, location });
    expect(location.replace).toHaveBeenCalledWith('/dashboard');
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('given a mobile shell, should keep the router', () => {
    const { router, location } = setup();
    landSignedIn('/dashboard', { router, location, nativeShell: true });
    expect(router.replace).toHaveBeenCalledWith('/dashboard');
    expect(location.replace).not.toHaveBeenCalled();
  });

  it('given a mobile shell and push history, should push with the router', () => {
    const { router, location } = setup();
    landSignedIn('/dashboard/d/p', { router, location, nativeShell: true, history: 'push' });
    expect(router.push).toHaveBeenCalledWith('/dashboard/d/p');
    expect(location.assign).not.toHaveBeenCalled();
  });

  it('given the current URL with a fragment, should step the address off it and load it cross-document', () => {
    const { router, location, windowHistory, storage, now } = setup('https://pagespace.test/dashboard/d/p#section');
    landSignedIn('/dashboard/d/p#section', { router, location, windowHistory, storage, now, nativeShell: false });
    expect(windowHistory.replaceState).toHaveBeenCalledWith({ tree: 1 }, '', '/auth/signin');
    expect(location.replace).toHaveBeenCalledWith('/dashboard/d/p#section');
    expect(windowHistory.replaceState.mock.invocationCallOrder[0]).toBeLessThan(location.replace.mock.invocationCallOrder[0]);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('given the current URL with another fragment, should load the new fragment cross-document', () => {
    const { router, location, windowHistory, storage, now } = setup('https://pagespace.test/dashboard?reauthenticate=1');
    landSignedIn('/dashboard?reauthenticate=1#step_up_token=x', { router, location, windowHistory, storage, now, nativeShell: false });
    expect(windowHistory.replaceState).toHaveBeenCalledWith({ tree: 1 }, '', '/auth/signin');
    expect(location.replace).toHaveBeenCalledWith('/dashboard?reauthenticate=1#step_up_token=x');
  });

  it('given push history and the current URL with a fragment, should still replace, leaving no step-off entry', () => {
    const { router, location, windowHistory, storage, now } = setup('https://pagespace.test/dashboard/d#x');
    landSignedIn('/dashboard/d#x', { router, location, windowHistory, storage, now, nativeShell: false, history: 'push' });
    expect(location.replace).toHaveBeenCalledWith('/dashboard/d#x');
    expect(location.assign).not.toHaveBeenCalled();
  });

  it('given the forced load came back to the same document, should use the router instead of loading again', () => {
    const { router, location, windowHistory, storage, now } = setup('https://pagespace.test/dashboard/d/p#section');
    const options = { router, location, windowHistory, storage, now, nativeShell: false };
    landSignedIn('/dashboard/d/p#section', options);
    landSignedIn('/dashboard/d/p#section', options);
    landSignedIn('/dashboard/d/p#section', options);
    expect(location.replace).toHaveBeenCalledTimes(2);
    expect(router.replace).toHaveBeenCalledTimes(1);
    expect(router.replace).toHaveBeenCalledWith('/dashboard/d/p#section');
  });

  it('given push history and a spent forced load, should push with the router', () => {
    const { router, location, windowHistory, storage, now } = setup('https://pagespace.test/dashboard/d#x');
    const options = { router, location, windowHistory, storage, now, nativeShell: false, history: 'push' as const };
    landSignedIn('/dashboard/d#x', options);
    landSignedIn('/dashboard/d#x', options);
    expect(location.replace).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith('/dashboard/d#x');
  });

  it('given a marker older than the TTL, should allow one more forced load', () => {
    const { router, location, windowHistory, storage } = setup('https://pagespace.test/dashboard/d/p#section');
    storage.setItem(LANDING_ATTEMPT_KEY, JSON.stringify({ href: 'https://pagespace.test/dashboard/d/p', at: 0 }));
    landSignedIn('/dashboard/d/p#section', { router, location, windowHistory, storage, now: () => LANDING_ATTEMPT_TTL_MS, nativeShell: false });
    expect(location.replace).toHaveBeenCalledTimes(1);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('given a marker for another destination, should allow the forced load', () => {
    const { router, location, windowHistory, storage, now } = setup('https://pagespace.test/dashboard/d/p#section');
    storage.setItem(LANDING_ATTEMPT_KEY, JSON.stringify({ href: 'https://pagespace.test/dashboard/other#a', at: 1_000_000 }));
    landSignedIn('/dashboard/d/p#section', { router, location, windowHistory, storage, now, nativeShell: false });
    expect(location.replace).toHaveBeenCalledTimes(1);
  });

  it('given no session storage, should use the router rather than risk a loop', () => {
    const { router, location, windowHistory, now } = setup('https://pagespace.test/dashboard/d/p#section');
    landSignedIn('/dashboard/d/p#section', { router, location, windowHistory, storage: null, now, nativeShell: false });
    expect(router.replace).toHaveBeenCalledWith('/dashboard/d/p#section');
    expect(location.replace).not.toHaveBeenCalled();
    expect(windowHistory.replaceState).not.toHaveBeenCalled();
  });

  it('given another URL with a fragment, should replace without stepping off or touching the marker', () => {
    const { router, location, windowHistory, storage, now } = setup('https://pagespace.test/auth/signin');
    landSignedIn('/dashboard/d/p#section', { router, location, windowHistory, storage, now, nativeShell: false });
    expect(location.replace).toHaveBeenCalledWith('/dashboard/d/p#section');
    expect(windowHistory.replaceState).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('given the current URL without a fragment, should replace directly', () => {
    const { router, location, windowHistory, storage, now } = setup('https://pagespace.test/dashboard#old');
    landSignedIn('/dashboard', { router, location, windowHistory, storage, now, nativeShell: false });
    expect(location.replace).toHaveBeenCalledWith('/dashboard');
    expect(windowHistory.replaceState).not.toHaveBeenCalled();
  });

  it('given a step-up grant in the fragment, should store the marker without the fragment', () => {
    const { router, location, windowHistory, storage, now } = setup('https://pagespace.test/dashboard?reauthenticate=1');
    landSignedIn('/dashboard?reauthenticate=1#step_up_token=secret-grant', { router, location, windowHistory, storage, now, nativeShell: false });
    const stored = storage.getItem(LANDING_ATTEMPT_KEY) ?? '';
    expect(JSON.parse(stored)).toEqual({ href: 'https://pagespace.test/dashboard?reauthenticate=1', at: 1_000_000 });
    expect(stored).not.toContain('step_up_token');
  });
});
