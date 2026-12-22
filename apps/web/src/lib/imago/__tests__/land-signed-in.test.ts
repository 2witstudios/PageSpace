import { describe, it, expect, vi } from 'vitest';
import { landSignedIn } from '../land-signed-in';

const setup = () => ({
  router: { push: vi.fn(), replace: vi.fn() },
  location: { assign: vi.fn(), replace: vi.fn() },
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
});
