// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/hooks/useWebAuthnSupport', () => ({ useWebAuthnSupport: () => true }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));
vi.mock('@simplewebauthn/browser', () => ({ startRegistration: async () => ({}) }));
vi.mock('@/lib/desktop-auth', () => ({
  getDevicePlatformFields: async () => ({}),
  handleDesktopAuthResponse: async () => false,
}));

import { PasskeySignupButton } from '../PasskeySignupButton';

const FAILED = '/d?welcome=true&inviteError=TOKEN_EXPIRED';

async function signUp(props: { inviteToken?: string }): Promise<string> {
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    Response.json(url.endsWith('/options') ? { options: { challenge: 'c' } } : { redirectUrl: FAILED })));
  const landed = vi.fn();
  render(<PasskeySignupButton csrfToken="csrf" nextPath="/d/drive/files" onSuccess={landed} {...props} />);
  await userEvent.click(screen.getByRole('button', { name: /create with passkey/i }));
  await userEvent.type(await screen.findByLabelText('Name'), 'Lena');
  await userEvent.type(screen.getByLabelText('Email'), 'lena@studio.example');
  await userEvent.click(screen.getByRole('checkbox'));
  await userEvent.click(screen.getAllByRole('button').at(-1)!);
  await waitFor(() => expect(landed).toHaveBeenCalled());
  return landed.mock.calls[0][0];
}

describe('PasskeySignupButton: where a new account lands', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('given an invite, should follow the server, which says why it failed', async () => {
    expect(await signUp({ inviteToken: 'token' })).toBe(FAILED);
  });

  it('given no invite, should go to the page that was asked for', async () => {
    expect(await signUp({})).toBe('/d/drive/files');
  });
});
