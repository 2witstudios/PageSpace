// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/hooks/useAuthCSRF', () => ({
  useAuthCSRF: () => ({ csrfToken: 'csrf', refreshToken: vi.fn() }),
}));

vi.mock('@/hooks/useOAuthSignIn', () => ({
  useOAuthSignIn: () => ({
    handleGoogleSignIn: vi.fn(),
    handleAppleSignIn: vi.fn(),
    isGoogleLoading: false,
    isAppleLoading: false,
    isWaitingForExternalAuth: false,
    waitingProvider: null,
    cancelExternalAuth: vi.fn(),
  }),
}));

vi.mock('@/hooks/useInAppBrowserNotice', () => ({
  useInAppBrowserNotice: () => ({ isInApp: false, appName: undefined }),
}));

vi.mock('@/components/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/auth')>()),
  GoogleOneTap: () => null,
  MagicLinkForm: () => <div data-testid="magic-link-form" />,
  PasskeySignupButton: () => null,
}));

import { SignUpClient } from '../SignUpClient';

const driveInvite = {
  kind: 'drive' as const,
  driveName: 'Studio',
  inviterName: 'Jono',
  inviterAccountType: 'human' as const,
  role: 'MEMBER' as const,
  email: 'lena@studio.example',
  isExistingUser: false,
};

describe('SignUpClient — v3 (Imago enabled)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('given a direct visit, should show "Get on the same page." as the h1 and no invite banner', () => {
    vi.stubEnv('NEXT_PUBLIC_IMAGO_V3_AUTH', 'true');
    render(<SignUpClient />);

    expect(screen.getByRole('heading', { level: 1, name: 'Get on the same page.' })).toBeInTheDocument();
    expect(screen.queryByText(/you’re joining/i)).not.toBeInTheDocument();
  });

  it('given a direct visit, should match sign-in: left-aligned heading, 42px provider buttons and one legal line', () => {
    vi.stubEnv('NEXT_PUBLIC_IMAGO_V3_AUTH', 'true');
    render(<SignUpClient />);

    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading.parentElement).toHaveClass('text-left');
    for (const name of ['Continue with Google', 'Continue with Apple']) {
      expect(screen.getByRole('button', { name })).toHaveClass('h-[42px]', 'rounded-[10px]');
    }
    expect(within(screen.getByTestId('auth-frame-card')).getAllByRole('link', { name: 'Terms' })).toHaveLength(1);
    expect(screen.getByText('Create your free workspace in seconds.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/auth/signin');
  });

  it('given a drive invite, should show the joining banner with the curly apostrophe', () => {
    vi.stubEnv('NEXT_PUBLIC_IMAGO_V3_AUTH', 'true');
    render(<SignUpClient inviteToken="ps_invite_x" inviteContext={driveInvite} />);

    const banner = screen.getByText(/you’re joining/i).closest('p');
    expect(banner).toHaveTextContent('You’re joining Studio, invited by Jono.');
  });
});
