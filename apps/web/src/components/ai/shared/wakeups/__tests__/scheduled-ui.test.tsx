// @vitest-environment jsdom
import '@/test/imago-setup';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';
import type { WakeupListItem } from '@/lib/wakeups/wakeup-shared';

const { fetchWithAuth, del } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), del: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth, del }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { PendingWakeupsChip } from '@/components/ai/shared/wakeups/PendingWakeupsChip';
import { AgentScheduledPanel } from '@/components/ai/page-agents/AgentScheduledPanel';

const inHours = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();

const item = (over: Partial<WakeupListItem>): WakeupListItem => ({
  id: 'w1',
  kind: 'at',
  prompt: 'Check the deploy',
  status: 'pending',
  createdBy: 'agent',
  fireAt: inHours(2),
  expiresAt: inHours(26),
  createdAt: new Date().toISOString(),
  conversationId: 'conv-1',
  conversationTitle: 'Launch prep',
  agentPageId: 'agent-1',
  agentTitle: 'Imago',
  watchTarget: null,
  pendingChangeCount: 0,
  quiet: null,
  ...over,
});

let server: WakeupListItem[] = [];

function wrap(children: ReactNode) {
  return <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>;
}

beforeEach(() => {
  vi.clearAllMocks();
  server = [
    item({}),
    item({ id: 'w2', kind: 'watch', prompt: 'Summarise edits', fireAt: null, createdBy: 'dream', watchTarget: 'Page Roadmap' }),
  ];
  fetchWithAuth.mockImplementation(async () => new Response(JSON.stringify({ wakeups: server }), { status: 200 }));
  del.mockImplementation(async (url: string) => {
    const id = url.split('/').pop();
    server = server.filter((w) => w.id !== id);
    return { ok: true };
  });
});

describe('PendingWakeupsChip', () => {
  it('should show the soonest wakeup for this conversation and cancel one from its list', async () => {
    render(wrap(<PendingWakeupsChip conversationId="conv-1" agentName="Imago" />));
    const chip = await screen.findByTestId('pending-wakeups-chip');
    expect(chip).toHaveTextContent(/^Imago will check back (today|tomorrow) \d{2}:\d{2} · \+1 more$/);
    expect(fetchWithAuth).toHaveBeenCalledWith('/api/wakeups?conversationId=conv-1');

    await userEvent.click(chip);
    const rows = await screen.findAllByTestId('scheduled-wakeup-row');
    expect(rows).toHaveLength(2);
    expect(within(rows[1]).getByText('From a dream')).toBeInTheDocument();

    await userEvent.click(within(rows[0]).getByRole('button', { name: /Cancel wakeup: Check the deploy/ }));
    expect(del).toHaveBeenCalledWith('/api/wakeups/w1');
    await waitFor(() => expect(screen.getByTestId('pending-wakeups-chip')).toHaveTextContent('Imago is watching Page Roadmap'));
  });

  it('given nothing pending, should render nothing', async () => {
    server = [];
    const { container } = render(wrap(<PendingWakeupsChip conversationId="conv-1" agentName="Imago" />));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});

describe('AgentScheduledPanel', () => {
  it('should list pending wakeups and active watches with prompt, timing, conversation and creator, each cancellable', async () => {
    const onOpen = vi.fn();
    render(wrap(<AgentScheduledPanel pageId="agent-1" onOpenConversation={onOpen} />));
    const rows = await screen.findAllByTestId('scheduled-wakeup-row');
    expect(fetchWithAuth).toHaveBeenCalledWith('/api/wakeups?agentPageId=agent-1');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('Check the deploy')).toBeInTheDocument();
    expect(within(rows[0]).getByText(/Fires (today|tomorrow) \d{2}:\d{2}/)).toBeInTheDocument();
    expect(within(rows[0]).getByText('Set by the agent')).toBeInTheDocument();
    expect(within(rows[1]).getByText(/Page Roadmap · Watching/)).toBeInTheDocument();
    expect(within(rows[1]).getByText('From a dream')).toBeInTheDocument();

    await userEvent.click(within(rows[0]).getByRole('button', { name: /Launch prep/ }));
    expect(onOpen).toHaveBeenCalledWith('conv-1');

    await userEvent.click(within(rows[1]).getByRole('button', { name: /Cancel watch/ }));
    expect(del).toHaveBeenCalledWith('/api/wakeups/w2');
    await waitFor(() => expect(screen.getAllByTestId('scheduled-wakeup-row')).toHaveLength(1));
  });

  it('should say when a watch is quiet because its agent is not in the drive', async () => {
    server = [item({ kind: 'watch', fireAt: null, watchTarget: 'Page Roadmap', quiet: 'not-in-drive' })];
    render(wrap(<AgentScheduledPanel pageId="agent-1" />));
    expect(await screen.findByText(/Page Roadmap · Quiet · the agent isn't in that drive/)).toBeInTheDocument();
  });

  it('given nothing scheduled, should explain how to schedule', async () => {
    server = [];
    render(wrap(<AgentScheduledPanel pageId="agent-1" />));
    expect(await screen.findByText('Nothing scheduled')).toBeInTheDocument();
  });
});
