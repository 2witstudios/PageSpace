// @vitest-environment jsdom
import '@/test/imago-setup';
import { beforeEach, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { useSpendContextStore } from '@/stores/useSpendContextStore';
import { useRetainedChatSelection } from '@/imago/retained-adapters/session-selection';
const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth, put: vi.fn() }));
vi.mock('@/stores/useSocketStore', () => ({ useSocketStore: (select: (s: { socket: null }) => unknown) => select({ socket: null }) }));
vi.mock('@/imago/retained-adapters/retained-provider', () => ({ RetainedSurface: ({ children }: { children: React.ReactNode }) => children }));
import { SpendStrip } from '../spend-strip/spend-strip';
import { HeaderSpendSource } from './header-spend-source';

const product = { source: 'drive_wallet', walletId: 'drive-wallet', label: 'Product wallet', driveName: 'Product', orgName: 'Org', remainingCents: 900, remainingCredits: '900' };
const own = { source: 'own_credits', walletId: 'own-wallet', label: 'Your credits', driveName: null, orgName: null, remainingCents: 100, remainingCredits: '100' };
const spends = ({ source, walletId }: typeof product | typeof own) => ({ kind: 'spend', source, walletId, fallbackApplied: false, fallbackFrom: null });

/** The spend answers of the stored conversation, and of its agent's drive while there is none (the agent's page names that drive). */
const answer = (options: readonly (typeof product | typeof own)[]) => {
  fetchWithAuth.mockImplementation(async (url: string) => new Response(JSON.stringify(
    url === '/api/wallets/conversations/c1'
      ? { conversationId: 'c1', driveId: 'product', chosenWalletId: null, options, resolved: spends(options[0]) }
      : { driveId: 'product', options, resolved: spends(options[0]) },
  )));
};

/** The head and the composer of one chat in the Product drive, over the same reads. */
const chat = (conversationId: string | null, hasMessages = false) => (
  <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false, fetcher: async () => ({ driveId: 'product' }) }}>
    <HeaderSpendSource agentId="agent" conversationId={conversationId} />
    <SpendStrip conversationId={conversationId} driveId="product" hasMessages={hasMessages} />
  </SWRConfig>
);
const open = (conversationId: string | null) => useRetainedChatSelection.getState().select(
  conversationId ? { sessionId: null, conversationId, agentId: 'agent', driveId: 'product', isReadOnly: false } : null,
);
const settled = () => waitFor(() => {
  expect(fetchWithAuth).toHaveBeenCalled();
  expect(screen.queryByTestId('composer-spend-strip-pending')).toBeNull();
});

beforeEach(() => {
  fetchWithAuth.mockReset();
  useSpendContextStore.setState({ entries: [], active: null });
  useRetainedChatSelection.getState().select(null);
});

it('SPEND-2 the composer names the source before the first message and the header chip names it throughout, but only where there is more than one source', async () => {
  answer([product, own]);
  // A new chat with nothing stored yet, then a stored one without a message.
  for (const conversationId of [null, 'c1']) {
    open(conversationId);
    const { unmount } = render(chat(conversationId));
    expect(await screen.findByRole('status', { name: 'Spending from' })).toHaveTextContent('Spending from Product wallet');
    expect((await screen.findByTestId('spend-source-chip')).getAttribute('aria-label')).toBe('Spending from Product wallet: 900 credits');
    unmount();
  }

  // Once there are messages the chip alone goes on naming it.
  const talking = render(chat('c1', true));
  expect((await screen.findByTestId('spend-source-chip')).getAttribute('aria-label')).toBe('Spending from Product wallet: 900 credits');
  await settled();
  expect(screen.queryByRole('status', { name: 'Spending from' })).toBeNull();
  talking.unmount();

  // One source: neither takes the place of the person's own balance (which the account menu shows).
  answer([own]);
  for (const conversationId of [null, 'c1']) {
    fetchWithAuth.mockClear();
    open(conversationId);
    const { unmount } = render(chat(conversationId));
    await settled();
    expect(screen.queryByTestId('spend-source-chip')).toBeNull();
    expect(screen.queryByRole('status', { name: 'Spending from' })).toBeNull();
    unmount();
  }
});
