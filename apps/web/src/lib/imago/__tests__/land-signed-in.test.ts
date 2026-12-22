import { describe, it, expect, vi } from 'vitest';
import { landSignedIn } from '../land-signed-in';

const setup = (href = 'https://pagespace.test/auth/signin') => ({
  router: { push: vi.fn(), replace: vi.fn() },
  location: { href, assign: vi.fn(), replace: vi.fn(), reload: vi.fn() },
});

describe('landSignedIn', () => {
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

  it('given a native shell, should keep the router', () => {
    const { router, location } = setup();
    landSignedIn('/dashboard', { router, location, nativeShell: true });
    expect(router.replace).toHaveBeenCalledWith('/dashboard');
    expect(location.replace).not.toHaveBeenCalled();
  });

  it('given a native shell and push history, should push with the router', () => {
    const { router, location } = setup();
    landSignedIn('/dashboard/d/p', { router, location, nativeShell: true, history: 'push' });
    expect(router.push).toHaveBeenCalledWith('/dashboard/d/p');
    expect(location.assign).not.toHaveBeenCalled();
  });

  it('given the current URL with a fragment, should reload because replace would only scroll', () => {
    const { router, location } = setup('https://pagespace.test/dashboard/d/p#section');
    landSignedIn('/dashboard/d/p#section', { router, location, nativeShell: false });
    expect(location.reload).toHaveBeenCalledTimes(1);
    expect(location.replace).not.toHaveBeenCalled();
  });

  it('given the current URL with another fragment, should move to the new fragment and then reload', () => {
    const { router, location } = setup('https://pagespace.test/dashboard?reauthenticate=1');
    landSignedIn('/dashboard?reauthenticate=1#step_up_token=x', { router, location, nativeShell: false });
    expect(location.replace).toHaveBeenCalledWith('/dashboard?reauthenticate=1#step_up_token=x');
    expect(location.reload).toHaveBeenCalledTimes(1);
    expect(location.replace.mock.invocationCallOrder[0]).toBeLessThan(location.reload.mock.invocationCallOrder[0]);
  });

  it('given push history and the current URL with a fragment, should reload', () => {
    const { router, location } = setup('https://pagespace.test/dashboard/d#x');
    landSignedIn('/dashboard/d#x', { router, location, nativeShell: false, history: 'push' });
    expect(location.reload).toHaveBeenCalledTimes(1);
    expect(location.assign).not.toHaveBeenCalled();
  });

  it('given another URL with a fragment, should replace without reloading', () => {
    const { router, location } = setup('https://pagespace.test/auth/signin');
    landSignedIn('/dashboard/d/p#section', { router, location, nativeShell: false });
    expect(location.replace).toHaveBeenCalledWith('/dashboard/d/p#section');
    expect(location.reload).not.toHaveBeenCalled();
  });

  it('given the current URL without a fragment, should replace without reloading', () => {
    const { router, location } = setup('https://pagespace.test/dashboard#old');
    landSignedIn('/dashboard', { router, location, nativeShell: false });
    expect(location.replace).toHaveBeenCalledWith('/dashboard');
    expect(location.reload).not.toHaveBeenCalled();
  });
});
