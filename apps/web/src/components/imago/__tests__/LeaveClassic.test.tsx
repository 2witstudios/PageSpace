// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const restore = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/restore-navigation-cookie', () => ({ restoreNavigationCookie: restore }));

import { LeaveClassic } from '../LeaveClassic';

const replace = vi.fn();
const at = (pathname: string, search = '', hash = '') => vi.stubGlobal('location', { pathname, search, hash, replace });

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe('LeaveClassic', () => {
  it('loads the Imago screen for the classic address, fragment kept', async () => {
    at('/dashboard/d1/settings/environments', '', '#top');
    render(<LeaveClassic hasSessionCookie />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/imago/d1/settings/environments#top'));
    expect(restore).not.toHaveBeenCalled();
  });

  it('restores the cookie first when there is none, and says it is working', async () => {
    at('/dashboard/d1');
    restore.mockResolvedValue('restored');
    render(<LeaveClassic hasSessionCookie={false} />);
    expect(screen.getByRole('status').textContent).toBe('Opening PageSpace…');
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/imago/d1'));
  });

  it('goes to sign-in, then the same screen, when the session is over', async () => {
    at('/dashboard/d1');
    restore.mockResolvedValue('signed-out');
    render(<LeaveClassic hasSessionCookie={false} />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/auth/signin?next=%2Fimago%2Fd1'));
  });

  it('offers another try, not the sign-in form, when the server could not be reached', async () => {
    at('/dashboard/d1');
    restore.mockResolvedValueOnce('unreachable').mockResolvedValueOnce('restored');
    render(<LeaveClassic hasSessionCookie={false} />);
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(replace).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/imago/d1'));
  });
});
