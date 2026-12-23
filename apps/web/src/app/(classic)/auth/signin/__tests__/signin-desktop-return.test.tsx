/** The desktop app's sign-in ends at its start address, so the page keeps the screen that was asked for. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

const state = vi.hoisted(() => ({ desktop: true, recovering: false, query: '' }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(state.query),
}));
vi.mock('@/hooks/useAuthCSRF', () => ({ useAuthCSRF: () => ({ csrfToken: 'csrf', refreshToken: vi.fn() }) }));
vi.mock('@/lib/desktop-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/desktop-auth')>()),
  isDesktopPlatform: () => state.desktop,
}));
vi.mock('../useSigninRecovery', () => ({ useSigninRecovery: () => ({ recovering: state.recovering }) }));
vi.mock('@/components/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/auth')>()),
  GoogleOneTap: () => null,
  MagicLinkForm: () => null,
  PasskeyLoginButton: () => null,
}));

import { DESKTOP_RETURN_TTL_MS, rememberDesktopReturn, takeDesktopReturn } from '@/lib/auth/desktop-return';
import { leaveWithoutReturn, signinRouteFromHere } from '@/lib/auth/resolve-signin-next';
import SignInPage from '../page';

const SCREEN = '/d/drive/files/page';

describe('sign-in page in the desktop app', () => {
  beforeEach(() => {
    sessionStorage.clear();
    takeDesktopReturn('ana');
    Object.assign(state, { desktop: true, recovering: false, query: `next=${encodeURIComponent(SCREEN)}` });
  });

  it('keeps the screen that was asked for', () => {
    render(<SignInPage />);
    expect(takeDesktopReturn('ana')).toBe(SCREEN);
  });

  it('counts its age from when the form goes away, however long it was open', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    render(<SignInPage />);
    now.mockReturnValue(DESKTOP_RETURN_TTL_MS * 10);
    window.dispatchEvent(new Event('pagehide'));
    const kept = takeDesktopReturn('ana');
    now.mockRestore();
    expect(kept).toBe(SCREEN);
  });

  it('counts it from a link to sign-up too', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const { unmount } = render(<SignInPage />);
    now.mockReturnValue(DESKTOP_RETURN_TTL_MS * 10);
    unmount();
    const kept = takeDesktopReturn('ana');
    now.mockRestore();
    expect(kept).toBe(SCREEN);
  });

  it('forgets an earlier screen when the session is recovered', () => {
    rememberDesktopReturn('/d/earlier/files');
    state.recovering = true;
    render(<SignInPage />);
    window.dispatchEvent(new Event('pagehide'));
    expect(takeDesktopReturn('ana')).toBeNull();
  });

  it('keeps nothing while the session may still be recovered, which goes there itself', () => {
    state.recovering = true;
    render(<SignInPage />);
    expect(takeDesktopReturn('ana')).toBeNull();
  });

  it('keeps nothing in a browser, whose sign-in goes there itself', () => {
    state.desktop = false;
    render(<SignInPage />);
    expect(takeDesktopReturn('ana')).toBeNull();
  });

  it('ends a sign-out, in a browser too, so a later expiry offers its way back again', () => {
    state.desktop = false;
    leaveWithoutReturn();
    render(<SignInPage />);
    window.history.replaceState(null, '', SCREEN);
    expect(signinRouteFromHere()).toBe(`/auth/signin?next=${encodeURIComponent(SCREEN)}`);
  });
});
