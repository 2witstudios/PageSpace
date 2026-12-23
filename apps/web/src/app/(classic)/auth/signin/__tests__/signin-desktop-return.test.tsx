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

import { takeDesktopReturn } from '@/lib/auth/desktop-return';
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
});
