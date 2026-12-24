// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const deepLink = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/desktop-exchange', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/desktop-exchange')>()),
  desktopExchangeDeepLink: deepLink,
}));

import DesktopExchangePage from '../page';

const replaceState = vi.fn();
const location = { pathname: '/auth/desktop-exchange', search: '', href: '', origin: 'http://localhost' };

beforeEach(() => {
  vi.clearAllMocks();
  deepLink.mockReturnValue('pagespace://auth-exchange?code=abc');
  location.href = 'http://localhost/auth/desktop-exchange';
  vi.stubGlobal('location', location);
  vi.spyOn(window.history, 'replaceState').mockImplementation(replaceState);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, 'electron');
});

describe('the desktop-exchange page', () => {
  it('opens the desktop app with the code, takes the code out of the address, and offers to carry on here', async () => {
    location.search = '?code=abc&next=%2Fimago%2Fd1';
    render(<DesktopExchangePage />);
    await waitFor(() => expect(location.href).toBe('pagespace://auth-exchange?code=abc'));
    expect(deepLink).toHaveBeenCalledTimes(1);
    expect(screen.getByText('You’re signed in')).toBeTruthy();
    expect(deepLink).toHaveBeenCalledWith('abc');
    expect(replaceState).toHaveBeenCalledWith(null, '', '/auth/desktop-exchange');
    expect(screen.getByRole('link', { name: 'Continue in this browser' }).getAttribute('href')).toBe('/imago/d1');
  });

  it('opens nothing without a code, and never claims the visitor is signed in', async () => {
    location.search = '';
    render(<DesktopExchangePage />);
    await screen.findByRole('link', { name: 'Continue in this browser' });
    expect(deepLink).not.toHaveBeenCalled();
    expect(screen.queryByText('You’re signed in')).toBeNull();
    expect(screen.getByText('Nothing to finish here')).toBeTruthy();
  });

  it('finishes nothing when the page is open inside the desktop app', async () => {
    Object.defineProperty(window, 'electron', { configurable: true, value: { isDesktop: true } });
    location.search = '?code=abc&next=%2Fimago%2Fd1';
    render(<DesktopExchangePage />);
    await screen.findByRole('link', { name: 'Continue in this browser' });
    expect(deepLink).not.toHaveBeenCalled();
    expect(replaceState).not.toHaveBeenCalled();
    expect(location.href).toBe('http://localhost/auth/desktop-exchange');
    expect(screen.getByText('Nothing to finish here')).toBeTruthy();
  });
});
