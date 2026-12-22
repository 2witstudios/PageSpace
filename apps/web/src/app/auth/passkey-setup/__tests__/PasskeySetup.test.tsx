// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { mockReplace, mockSupported } = vi.hoisted(() => ({
  mockReplace: vi.fn(),
  mockSupported: vi.fn(),
}));

// landSignedIn's browser/native choice is tested on its own (lib/imago/__tests__/land-signed-in);
// here it stands in for the router so these tests keep asserting where the user lands.
vi.mock('@/lib/imago/land-signed-in', () => ({
  landSignedIn: (
    destination: string,
    options: { router: { push: (href: string) => void; replace: (href: string) => void }; history?: 'push' | 'replace' },
  ) => (options.history === 'push' ? options.router.push(destination) : options.router.replace(destination)),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/hooks/useWebAuthnSupport', () => ({
  useWebAuthnSupport: () => mockSupported(),
}));

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

import PasskeySetupPage from '../page';

describe('PasskeySetupPage — skip destination', () => {
  beforeEach(() => {
    mockReplace.mockReset();
    mockSupported.mockReturnValue(true);
  });

  afterEach(() => vi.unstubAllEnvs());

  it('given Imago is enabled, should show the v3 copy and send "Skip for now" to /dashboard for the middleware to forward', async () => {
    vi.stubEnv('NEXT_PUBLIC_IMAGO_V3_AUTH', 'true');
    render(<PasskeySetupPage />);

    expect(screen.getByRole('heading', { level: 1, name: 'Secure your account' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /register a passkey/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Skip for now' }));

    expect(mockReplace).toHaveBeenCalledWith('/dashboard');
  });

  it('given Imago is off, should send "Skip for now" to /dashboard', async () => {
    vi.stubEnv('NEXT_PUBLIC_IMAGO_V3_AUTH', undefined);
    render(<PasskeySetupPage />);

    await userEvent.click(screen.getByRole('button', { name: 'Skip for now' }));

    expect(mockReplace).toHaveBeenCalledWith('/dashboard');
  });

  it('given WebAuthn is unsupported, should show the notice and a "Continue" to /dashboard (forwarded to Imago) with the v3 look', async () => {
    vi.stubEnv('NEXT_PUBLIC_IMAGO_V3_AUTH', 'true');
    mockSupported.mockReturnValue(false);
    render(<PasskeySetupPage />);

    expect(screen.getByText(/this browser doesn.t support passkeys/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(mockReplace).toHaveBeenCalledWith('/dashboard');
  });
});
