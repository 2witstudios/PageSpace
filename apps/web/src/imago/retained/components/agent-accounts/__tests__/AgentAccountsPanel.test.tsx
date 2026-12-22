// @vitest-environment jsdom
/**
 * L2·G2 review (Codex P2) — the Accounts panel renders INSIDE the agent
 * settings `<form>`. Its buttons must never submit that form: clicking Add
 * account or Revoke would otherwise persist unrelated dirty agent settings.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';

afterEach(cleanup);
import { ApiRequestError } from '@/imago/retained/lib/auth/auth-fetch';

const WEATHER = { id: 'acct_1', kind: 'api_key', name: 'Weather', ownerKind: 'agent_page', providerSlug: null, allowedOrigins: ['https://api.weather.example:443'], acknowledgment: 'dedicated_agent_account', status: 'active', upstreamRevocation: null, lastUsedAt: null, createdAt: 1, revokedAt: null, ready: true, publicKey: null, loginName: null, signedInUntil: null };
const listed = vi.hoisted(() => ({ accounts: [] as unknown[], legacy: undefined as { pageId: string; accounts: unknown[] } | undefined }));
const mockPost = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('@/imago/retained/hooks/useAgentAccounts', () => ({
  agentAccountsUrl: () => '/api/agents/p/accounts',
  useAgentAccounts: () => ({ configured: true, isLoading: false, error: undefined, mutate: vi.fn(), accounts: listed.accounts, legacy: listed.legacy }),
}));
vi.mock('@/imago/retained/lib/auth/auth-fetch', async (importOriginal) => ({ ...await importOriginal<typeof import('@/imago/retained/lib/auth/auth-fetch')>(), post: mockPost }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { AgentAccountsPanel } from '../AgentAccountsPanel';

beforeEach(() => {
  vi.spyOn(window, 'confirm').mockReturnValue(false);
  mockPost.mockClear();
  listed.accounts = [WEATHER];
  listed.legacy = undefined;
});

describe('AgentAccountsPanel inside a form', () => {
  it('offers reconnect and revoke for an expired legacy Google account in personal settings', async () => {
    listed.accounts = [];
    listed.legacy = { pageId: 'imago', accounts: [{ ...WEATHER, id: 'legacy-google', kind: 'oauth2', providerSlug: 'google', status: 'needs_reauth' }] };
    mockPost.mockRejectedValueOnce(new Error('Google offline'));
    vi.mocked(window.confirm).mockReturnValue(true);
    render(<AgentAccountsPanel scope={{ kind: 'user' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(mockPost).toHaveBeenCalledWith('/api/agent-accounts/oauth/google/start', { reconnectAccountId: 'legacy-google', returnTo: '/imago/account/agent-accounts' });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Reconnect' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(mockPost).toHaveBeenCalledWith('/api/agent-accounts/legacy-google/revoke', {});
  });
  it('offers a separate Google enrollment with fresh permissions when the legacy identity cannot be verified', async () => {
    listed.accounts = [];
    listed.legacy = { pageId: 'imago', accounts: [{ ...WEATHER, id: 'legacy-google', kind: 'oauth2', providerSlug: 'google', status: 'needs_reauth' }] };
    mockPost.mockRejectedValueOnce(new ApiRequestError('legacy_identity_unavailable', 409));
    render(<AgentAccountsPanel scope={{ kind: 'user' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add a new Google account' }));
    expect(screen.getByRole('radio', { name: 'A Google account' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('checkbox', { name: /read without asking/i }).getAttribute('aria-checked')).toBe('false');
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('given Add account and Revoke clicked, should never submit the surrounding settings form', () => {
    const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <AgentAccountsPanel scope={{ kind: 'agent_page', pageId: 'p' }} />
      </form>,
    );
    fireEvent.click(screen.getByRole('button', { name: /revoke/i }));
    fireEvent.click(screen.getByRole('button', { name: /add account/i }));
    const actual = onSubmit.mock.calls.length;
    const expected = 0;
    expect(actual).toEqual(expected);
  });

  it('given an account, should show its name, site and the acknowledgment it was added with — never a key', () => {
    render(<AgentAccountsPanel scope={{ kind: 'agent_page', pageId: 'p' }} />);
    const actual = [screen.queryByText('Weather') !== null, screen.queryByText(/api\.weather\.example/) !== null, screen.queryByText('Dedicated account') !== null];
    const expected = [true, true, true];
    expect(actual).toEqual(expected);
  });

  it('given a website login you are signed in to, should show "Signed in: until <date> · Sign out", and Sign out signs you out without submitting the form', async () => {
    const until = Date.UTC(2026, 11, 7);
    listed.accounts = [WEATHER, { ...WEATHER, id: 'acct_login', kind: 'password', name: 'Shop', allowedOrigins: ['https://shop.example:443'], loginName: 'agent', signedInUntil: until }, { ...WEATHER, id: 'acct_login_2', kind: 'password', name: 'Other', loginName: 'agent', signedInUntil: null }];
    const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <AgentAccountsPanel scope={{ kind: 'agent_page', pageId: 'p' }} />
      </form>,
    );
    const line = screen.getByTestId('signed-in-acct_login');
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    const actual = {
      text: line.textContent?.includes(`Signed in: until ${new Date(until).toLocaleDateString(undefined, { dateStyle: 'medium' })}`),
      onlyOne: screen.queryAllByRole('button', { name: 'Sign out' }).length,
      posted: mockPost.mock.calls.map((call) => (call as unknown[])[0]),
      submitted: onSubmit.mock.calls.length,
    };
    expect(actual).toEqual({ text: true, onlyOne: 1, posted: ['/api/agent-accounts/acct_login/sign-out'], submitted: 0 });
  });
});
