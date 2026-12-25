import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setAppNavigator, navigateInApp } from '../app-navigator';

// The auth store's global `auth:expired` listener has no React context of its own, so it
// navigates through the router useAuth() registered. How that router leaves for /auth/* is
// its own decision (retained-adapters/navigation.ts).
describe('navigateInApp', () => {
  const originalLocation = window.location;

  beforeEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, assign: vi.fn() },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  });

  it('routes through the registered navigator rather than touching window.location', () => {
    const navigate = vi.fn();
    setAppNavigator(navigate);

    navigateInApp('/auth/signin');

    expect(navigate).toHaveBeenCalledWith('/auth/signin');
    // The registered router decides how to leave; this module does not load a page itself.
    expect(window.location.assign).not.toHaveBeenCalled();
  });

  it('uses the most recently registered navigator', () => {
    const stale = vi.fn();
    const current = vi.fn();
    setAppNavigator(stale);
    setAppNavigator(current);

    navigateInApp('/dashboard');

    expect(current).toHaveBeenCalledWith('/dashboard');
    expect(stale).not.toHaveBeenCalled();
  });
});
