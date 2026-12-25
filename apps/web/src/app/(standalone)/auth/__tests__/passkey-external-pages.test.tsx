/**
 * Page-wiring tests for the two external-browser passkey handoff pages.
 *
 * The security-relevant behaviour lives in the page, not the dumb view:
 *  - opened in the desktop app window -> point to the browser, start nothing;
 *  - otherwise a CLICK is required before the WebAuthn ceremony;
 *  - register first reads which account the passkey goes to and stops on a
 *    different-account session.
 *
 * URL parsing is covered by passkeyExternal.test.ts, so the parsers are mocked.
 */

import { StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const state = { desktop: false };

vi.mock('@/lib/desktop-auth', async (io) => ({
  ...(await io<typeof import('@/lib/desktop-auth')>()),
  isDesktopPlatform: () => state.desktop,
}));

const runSignIn = vi.fn();
vi.mock('@/components/auth/runPasskeyExternalCeremony', () => ({
  runPasskeyExternalCeremony: (...a: unknown[]) => runSignIn(...a),
}));

const runRegister = vi.fn();
vi.mock('@/components/auth/runPasskeyRegisterExternalCeremony', () => ({
  runPasskeyRegisterExternalCeremony: (...a: unknown[]) => runRegister(...a),
}));

vi.mock('@/components/auth/passkeyExternal', async (io) => ({
  ...(await io<typeof import('@/components/auth/passkeyExternal')>()),
  parsePasskeyExternalParams: () => ({ deviceId: 'd', deviceName: 'Mac', shell: undefined }),
  parsePasskeyRegisterExternalParams: () => ({
    deviceId: 'd',
    deviceName: 'Mac',
    handoffToken: 'tok',
    shell: undefined,
  }),
}));

import PasskeyExternalPage from '../passkey-external/page';
import PasskeyRegisterExternalPage from '../passkey-register-external/page';

const never = () => new Promise<never>(() => {});

beforeEach(() => {
  vi.clearAllMocks();
  state.desktop = false;
  runSignIn.mockImplementation(never);
  runRegister.mockImplementation(never);
});

describe('passkey-external (sign-in) page', () => {
  it('requires a click before starting the ceremony', async () => {
    render(<StrictMode><PasskeyExternalPage /></StrictMode>);
    const btn = await screen.findByRole('button', { name: /sign in with a passkey/i });
    expect(runSignIn).not.toHaveBeenCalled();
    fireEvent.click(btn);
    expect(runSignIn).toHaveBeenCalledTimes(1);
  });

  it('points to the browser and starts nothing when opened in the desktop app window', async () => {
    state.desktop = true;
    render(<StrictMode><PasskeyExternalPage /></StrictMode>);
    expect(await screen.findByText(/open pagespace in your browser/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /sign in with a passkey/i })).not.toBeInTheDocument();
    expect(runSignIn).not.toHaveBeenCalled();
  });
});

describe('passkey-register-external page', () => {
  it('shows the account, requires a click, then runs the ceremony', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ name: 'Ada Lovelace', maskedEmail: 'ad***@example.com', sessionMismatch: false }),
      })),
    );
    render(<StrictMode><PasskeyRegisterExternalPage /></StrictMode>);
    expect(await screen.findByText(/ada lovelace/i)).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: /add passkey/i });
    expect(runRegister).not.toHaveBeenCalled();
    fireEvent.click(btn);
    expect(runRegister).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('stops on a different-account session without running the ceremony', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ name: 'Ada Lovelace', maskedEmail: 'ad***@example.com', sessionMismatch: true }),
      })),
    );
    render(<StrictMode><PasskeyRegisterExternalPage /></StrictMode>);
    expect(await screen.findByText(/signed in as a different account/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add passkey/i })).not.toBeInTheDocument();
    expect(runRegister).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('offers Try again on a retryable 503, then shows the account when the retry succeeds', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ error: 'Could not check your session, please try again', retryable: true }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ name: 'Ada Lovelace', maskedEmail: 'ad***@example.com', sessionMismatch: false }),
      });
    vi.stubGlobal('fetch', fetchSpy);
    render(<StrictMode><PasskeyRegisterExternalPage /></StrictMode>);
    const retry = await screen.findByRole('button', { name: /try again/i });
    expect(screen.queryByRole('button', { name: /add passkey/i })).not.toBeInTheDocument();
    expect(runRegister).not.toHaveBeenCalled();
    fireEvent.click(retry);
    // The retry re-runs the account read with the in-memory token (no reload).
    expect(await screen.findByText(/ada lovelace/i)).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it('shows the different-account screen when the options ceremony reports a mismatch', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ name: 'Ada Lovelace', maskedEmail: 'ad***@example.com', sessionMismatch: false }),
      })),
    );
    runRegister.mockResolvedValue({ ok: false, error: 'different account', sessionMismatch: true });
    render(<StrictMode><PasskeyRegisterExternalPage /></StrictMode>);
    fireEvent.click(await screen.findByRole('button', { name: /add passkey/i }));
    expect(await screen.findByText(/signed in as a different account/i)).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it.each([
    ['a 401 invalid/expired token', 401],
    ['a 429 rate limit', 429],
  ])('shows no Add button and never starts the ceremony on %s', async (_label, httpStatus) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: httpStatus,
        json: async () => ({ error: 'nope' }),
      })),
    );
    render(<StrictMode><PasskeyRegisterExternalPage /></StrictMode>);
    // It settles off the loading state without ever offering the button.
    await screen.findByText(/close this window and try again/i);
    expect(screen.queryByRole('button', { name: /add passkey/i })).not.toBeInTheDocument();
    expect(runRegister).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('points to the browser and never fetches when opened in the desktop app window', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    state.desktop = true;
    render(<StrictMode><PasskeyRegisterExternalPage /></StrictMode>);
    expect(await screen.findByText(/open pagespace in your browser/i)).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(runRegister).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
