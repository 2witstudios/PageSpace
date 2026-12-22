// @vitest-environment jsdom
import { describe, test, vi, beforeEach } from 'vitest';
import { assert } from 'riteway/vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { AgentDreamsPanel, type AgentDreamsResponse } from './AgentDreamsPanel';

const { fetchWithAuth, post } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), post: vi.fn() }));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({
  fetchWithAuth,
  post,
  ApiRequestError: class ApiRequestError extends Error {},
}));
vi.mock('@/imago/retained-adapters/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={`/imago${href}`} {...rest}>{children}</a>,
}));

const dream = {
  id: 'd1',
  status: 'succeeded' as const,
  trigger: 'manual' as const,
  startedAt: new Date(Date.now() - 60_000).toISOString(),
  finishedAt: new Date(Date.now() - 60_000).toISOString(),
  error: null,
  followUps: [],
  journal: { pageId: 'journal-1', title: '2026-12-01' },
};

const body: AgentDreamsResponse = {
  dreamEnabled: true,
  isOwner: true,
  ownerName: 'Ada',
  entitled: true,
  driveId: 'home-1',
  dreamNow: { limit: 3, used: 0, remaining: 3 },
  lastDream: dream,
  recent: [dream],
};

beforeEach(() => {
  vi.clearAllMocks();
  fetchWithAuth.mockResolvedValue({ ok: true, json: async () => body });
  post.mockResolvedValue({ outcome: { status: 'succeeded' } });
});

const mount = () => render(
  <SWRConfig value={{ provider: () => new Map() }}>
    <AgentDreamsPanel pageId="imago-1" />
  </SWRConfig>,
);

describe('AgentDreamsPanel (Imago)', () => {
  test('the last dream with its journal link, and Dream now', async () => {
    mount();
    const link = await screen.findByRole('link', { name: /Read the journal for 2026-12-01/ });

    assert({
      given: 'an agent that dreamt a minute ago',
      should: 'show its status, the journal link through the Imago address, and Dream now with today\'s allowance',
      actual: {
        status: screen.getByText('Dreamt') !== null,
        href: link.getAttribute('href'),
        allowance: screen.getByText(/3 of 3 left in any 24 hours/) !== null,
      },
      expected: { status: true, href: '/imago/dashboard/home-1/journal-1', allowance: true },
    });

    fireEvent.click(screen.getByRole('button', { name: /Dream now/ }));
    await waitFor(() => {
      assert({
        given: 'Dream now pressed',
        should: 'start a dream for this agent',
        actual: post.mock.calls[0]?.[0],
        expected: '/api/pages/imago-1/dreams',
      });
    });
  });
});
