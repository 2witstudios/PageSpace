// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const restore = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/restore-navigation-cookie', () => ({ restoreNavigationCookie: restore }));
vi.mock('@/components/auth/AuthLayout', () => ({ AuthLayout: ({ children }: { children: React.ReactNode }) => children }));

import RestoreSessionPage from '../page';

const replace = vi.fn();
const reload = vi.fn();
const at = (pathname: string, search = '', hash = '') => vi.stubGlobal('location', { pathname, search, hash, replace, reload });

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe('the session-restoring page', () => {
  it('puts the cookie back, then loads the screen it stands in for', async () => {
    at('/d/d1/files/p1', '?a=b', '#step_up_token=secret');
    restore.mockResolvedValue('restored');
    render(<RestoreSessionPage />);
    expect(screen.getByText('Opening PageSpace…')).toBeTruthy();
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(replace).not.toHaveBeenCalled();
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain('secret');
  });

  it('opens home when it was visited itself', async () => {
    at('/auth/restore-session');
    restore.mockResolvedValue('restored');
    render(<RestoreSessionPage />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/d'));
  });

  it('goes to sign-in, then the same screen, when the session is over', async () => {
    at('/account/billing', '?a=b');
    restore.mockResolvedValue('signed-out');
    render(<RestoreSessionPage />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/auth/signin?next=%2Faccount%2Fbilling%3Fa%3Db'));
  });

  it('offers another try when the server could not be reached', async () => {
    at('/d/d1');
    restore.mockResolvedValueOnce('unreachable').mockResolvedValueOnce('restored');
    render(<RestoreSessionPage />);
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/auth/signin?next=%2Fd%2Fd1');
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it('stops, instead of loading for ever, when the cookie did not stick', async () => {
    at('/d/d1');
    restore.mockResolvedValue('restored');
    render(<RestoreSessionPage />).unmount();
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    render(<RestoreSessionPage />);
    await screen.findByRole('button', { name: 'Try again' });
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
