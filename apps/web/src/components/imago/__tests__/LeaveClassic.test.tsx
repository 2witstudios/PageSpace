// @vitest-environment jsdom
import { render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({ refreshAuthSession: refresh }));

import { LeaveClassic } from '../LeaveClassic';

const replace = vi.fn();
const at = (pathname: string, search = '') => vi.stubGlobal('location', { pathname, search, replace });

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe('LeaveClassic', () => {
  it('loads the Imago screen for the classic address', async () => {
    at('/dashboard/d1/settings/environments');
    render(<LeaveClassic hasSessionCookie />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/imago/d1/settings/environments'));
    expect(refresh).not.toHaveBeenCalled();
  });

  it('restores the cookie first when there is none', async () => {
    at('/dashboard/d1');
    refresh.mockResolvedValue({ success: true });
    render(<LeaveClassic hasSessionCookie={false} />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/imago/d1'));
    expect(refresh).toHaveBeenCalledWith({ allowSignOut: false });
  });

  it.each([
    ['is refused', () => refresh.mockResolvedValue({ success: false })],
    ['fails', () => refresh.mockRejectedValue(new Error('offline'))],
  ])('goes to sign-in, then the same screen, when the refresh %s', async (_, arrange) => {
    at('/dashboard/d1');
    arrange();
    render(<LeaveClassic hasSessionCookie={false} />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/auth/signin?next=%2Fimago%2Fd1'));
  });
});
