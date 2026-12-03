// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import useSWR from 'swr';
import { ImagoAccountsPanel } from '../ImagoAccountsPanel';

vi.mock('swr', () => ({ default: vi.fn() }));
afterEach(cleanup);

it('lists built-in credentials in Classic and links to user settings without exposing editing controls', () => {
  vi.mocked(useSWR).mockReturnValue({
    data: {
      configured: true,
      accounts: [{ id: 'legacy', name: 'Legacy calendar', ownerKind: 'agent_page', allowedOrigins: ['https://calendar.example:443'] }],
    },
    error: undefined,
    isLoading: false,
    isValidating: false,
    mutate: vi.fn(),
  });
  render(<ImagoAccountsPanel pageId="imago" />);
  expect(useSWR).toHaveBeenCalledWith('/api/agents/imago/accounts/available', expect.any(Function));
  expect(screen.getByText('Legacy calendar')).toBeTruthy();
  expect(screen.getByText('Owned by this page')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Manage credentials' }).getAttribute('href')).toBe('/settings/agent-accounts');
  expect(screen.queryByRole('button')).toBeNull();
});
