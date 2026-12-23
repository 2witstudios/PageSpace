// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const deepLink = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/desktop-exchange', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/desktop-exchange')>()),
  desktopExchangeDeepLink: deepLink,
}));

const exchangeCodeShell = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/lib/auth/exchange-codes', () => ({ exchangeCodeShell }));

import DesktopExchangePage from '../page';

/** Renders the page as the server does: from the address's query, then in the browser. */
const open = async (search: string) => {
  location.search = search;
  const query: Record<string, string | string[]> = {};
  const params = new URLSearchParams(search);
  for (const key of new Set(params.keys())) {
    const all = params.getAll(key);
    query[key] = all.length > 1 ? all : all[0];
  }
  render(await DesktopExchangePage({ searchParams: Promise.resolve(query) }));
};

const replaceState = vi.fn();
const location = { pathname: '/auth/desktop-exchange', search: '', href: '', origin: 'http://localhost' };

beforeEach(() => {
  vi.clearAllMocks();
  exchangeCodeShell.mockResolvedValue(undefined);
  deepLink.mockResolvedValue('pagespace://auth-exchange?code=abc');
  location.href = 'http://localhost/auth/desktop-exchange';
  vi.stubGlobal('location', location);
  vi.spyOn(window.history, 'replaceState').mockImplementation(replaceState);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the desktop-exchange page', () => {
  it('opens the desktop app with the code, takes the code out of the address, and offers to carry on here', async () => {
    await open('?code=abc&next=%2Fimago%2Fd1');
    await waitFor(() => expect(location.href).toBe('pagespace://auth-exchange?code=abc'));
    expect(deepLink).toHaveBeenCalledTimes(1);
    expect(screen.getByText('You’re signed in')).toBeTruthy();
    expect(deepLink).toHaveBeenCalledWith('abc', 'pagespace');
    expect(replaceState).toHaveBeenCalledWith(null, '', '/auth/desktop-exchange');
    expect(screen.getByRole('link', { name: 'Continue in this browser' }).getAttribute('href')).toBe('/imago/d1');
  });

  it('opens nothing without a code, and never claims the visitor is signed in', async () => {
    await open('');
    await screen.findByRole('link', { name: 'Continue in this browser' });
    expect(deepLink).not.toHaveBeenCalled();
    expect(screen.queryByText('You’re signed in')).toBeNull();
    expect(screen.getByText('Nothing to finish here')).toBeTruthy();
    // A reload after either app's hand-off lands here, so it names neither.
    expect(screen.getByText(/from a PageSpace desktop app/)).toBeTruthy();
  });

  it('opens and names the app the server recorded with the code', async () => {
    exchangeCodeShell.mockResolvedValue('coder');
    await open('?code=abc');
    expect(exchangeCodeShell).toHaveBeenCalledWith('abc');
    await waitFor(() => expect(deepLink).toHaveBeenCalledWith('abc', 'coder'));
    expect(screen.getByText(/Return to the PageSpace Coder desktop app/)).toBeTruthy();
  });

  it('never takes the app from the address', async () => {
    exchangeCodeShell.mockResolvedValue('coder');
    await open('?code=abc&shell=pagespace&scheme=evil');
    await waitFor(() => expect(deepLink).toHaveBeenCalledWith('abc', 'coder'));
  });

  it('asks about the same code it hands over when the address holds two', async () => {
    exchangeCodeShell.mockResolvedValue('coder');
    await open('?code=abc&code=other');
    expect(exchangeCodeShell).toHaveBeenCalledWith('abc');
    await waitFor(() => expect(deepLink).toHaveBeenCalledWith('abc', 'coder'));
  });

  it.each([undefined, 'evil'])('opens PageSpace when the record says %j', async (recorded) => {
    exchangeCodeShell.mockResolvedValue(recorded);
    await open('?code=abc');
    await waitFor(() => expect(deepLink).toHaveBeenCalledWith('abc', 'pagespace'));
    expect(screen.getByText(/Return to the PageSpace desktop app/)).toBeTruthy();
  });
});
