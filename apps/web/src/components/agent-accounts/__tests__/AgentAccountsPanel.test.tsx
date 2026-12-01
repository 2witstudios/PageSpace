/**
 * L2·G2 review (Codex P2) — the Accounts panel renders INSIDE the agent
 * settings `<form>`. Its buttons must never submit that form: clicking Add
 * account or Revoke would otherwise persist unrelated dirty agent settings.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const WEATHER = { id: 'acct_1', kind: 'api_key', name: 'Weather', ownerKind: 'agent_page', providerSlug: null, allowedOrigins: ['https://api.weather.example:443'], acknowledgment: 'dedicated_agent_account', status: 'active', upstreamRevocation: null, lastUsedAt: null, createdAt: 1, revokedAt: null, ready: true, publicKey: null, loginName: null, signedInUntil: null };
const listed = vi.hoisted(() => ({ accounts: [] as unknown[] }));
const mockPost = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('@/hooks/useAgentAccounts', () => ({
  agentAccountsUrl: () => '/api/agents/p/accounts',
  useAgentAccounts: () => ({ configured: true, isLoading: false, error: undefined, mutate: vi.fn(), accounts: listed.accounts }),
}));
vi.mock('@/lib/auth/auth-fetch', () => ({ post: mockPost }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { AgentAccountsPanel } from '../AgentAccountsPanel';

beforeEach(() => {
  vi.spyOn(window, 'confirm').mockReturnValue(false);
  mockPost.mockClear();
  listed.accounts = [WEATHER];
});

describe('AgentAccountsPanel inside a form', () => {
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
