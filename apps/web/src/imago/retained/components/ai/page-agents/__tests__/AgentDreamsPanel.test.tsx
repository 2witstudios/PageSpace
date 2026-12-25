// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SWRConfig } from 'swr';
import { forwardRef, useImperativeHandle, useState } from 'react';
import { AgentDreamsPanel, type AgentDreamsResponse } from '@/imago/retained/components/ai/page-agents/AgentDreamsPanel';
import PageAgentSettingsTab, { type PageAgentSettingsTabRef } from '@/imago/retained/components/ai/page-agents/PageAgentSettingsTab';

const { fetchWithAuth, post, patch, toast } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('sonner', () => ({ toast }));
vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth,
  post,
  patch,
  ApiRequestError: class ApiRequestError extends Error {
    constructor(message: string, readonly status: number, readonly body?: unknown) { super(message); }
  },
}));
vi.mock('@/lib/ai/shared/hooks/useAgentMembership', () => ({
  useAgentMembership: () => ({ membership: null, membershipUserRole: 'MEMBER', driveRoles: [], updateRole: vi.fn(), isSaving: false }),
}));
vi.mock('@/components/ai/page-agents/AgentDrivesCard', () => ({ AgentDrivesCard: () => null }));
vi.mock('@/imago/retained/components/ai/page-agents/AgentIntegrationsPanel', () => ({ AgentIntegrationsPanel: () => null }));

const dream = {
  id: 'd1',
  status: 'succeeded' as const,
  trigger: 'scheduled' as const,
  startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
  finishedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
  error: null,
  followUps: [{ topic: 'Check whether the agenda was written', reason: 'Review moved to Friday', wakeupId: 'w1', fireAt: '2026-12-02T14:00:00.000Z' }],
  journal: { pageId: 'journal-1', title: '2026-12-01' },
};

function response(overrides: Partial<AgentDreamsResponse> = {}): AgentDreamsResponse {
  return {
    dreamEnabled: true,
    isOwner: true,
    ownerName: 'Ada',
    entitled: true,
    driveId: 'drive-1',
    dreamNow: { limit: 3, used: 1, remaining: 2 },
    lastDream: dream,
    recent: [dream],
    ...overrides,
  };
}

function serve(body: AgentDreamsResponse) {
  fetchWithAuth.mockResolvedValue({ ok: true, json: async () => body });
}

function renderPanel() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <AgentDreamsPanel pageId="agent-1" />
    </SWRConfig>,
  );
}

beforeEach(() => vi.clearAllMocks());

describe('AgentDreamsPanel', () => {

  it('shows the last dream\'s status, time, journal link and follow-ups', async () => {
    serve(response());
    renderPanel();

    expect(await screen.findByText('Dreamt')).toBeInTheDocument();
    expect(screen.getByText(/3 hours ago · Nightly/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Read the journal for 2026-12-01/ })).toHaveAttribute('href', '/drive-1/files/journal-1');
    expect(screen.getByText('Check whether the agenda was written')).toBeInTheDocument();
    expect(screen.getByText(/in Dream check-ins/)).toBeInTheDocument();
    expect(screen.getByText(/2 of 3 left in any 24 hours/)).toBeInTheDocument();
    expect(fetchWithAuth).toHaveBeenCalledWith('/api/pages/agent-1/dreams');
  });

  it('Dream now runs a dream and refreshes', async () => {
    serve(response({ lastDream: null, recent: [] }));
    post.mockResolvedValue({ outcome: { status: 'succeeded' } });
    const user = userEvent.setup();
    renderPanel();

    await user.click(await screen.findByRole('button', { name: /Dream now/ }));

    expect(post).toHaveBeenCalledWith('/api/pages/agent-1/dreams');
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(2));
  });

  it('says why a skipped Dream now did nothing', async () => {
    serve(response());
    post.mockResolvedValue({ outcome: { status: 'skipped', message: 'Nothing new to dream about since the last dream.' } });
    const user = userEvent.setup();
    renderPanel();

    await user.click(await screen.findByRole('button', { name: /Dream now/ }));
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Nothing new to dream about since the last dream.'));
  });

  it.each([
    [{ isOwner: false }, /Only Ada can start a dream/],
    [{ entitled: false }, /Dreams need a plan that includes Memory/],
    [{ dreamNow: { limit: 3, used: 3, remaining: 0 } }, /started 3 dreams in the past 24 hours/],
  ])('disables Dream now and explains why (%o)', async (overrides, reason) => {
    serve(response(overrides));
    renderPanel();

    expect(await screen.findByRole('button', { name: /Dream now/ })).toBeDisabled();
    expect(screen.getByText(reason)).toBeInTheDocument();
  });
});

describe('PageAgentSettingsTab Dreams section', () => {
  const Harness = forwardRef<PageAgentSettingsTabRef, object>((_, ref) => {
    const [config, setConfig] = useState({ systemPrompt: '', enabledTools: [], availableTools: [], dreamEnabled: false });
    const inner = { current: null as PageAgentSettingsTabRef | null };
    useImperativeHandle(ref, () => ({ submitForm: () => inner.current?.submitForm(), discardChanges: () => inner.current?.discardChanges(), isSaving: false }));
    return (
      <PageAgentSettingsTab
        ref={(instance) => { inner.current = instance; }}
        pageId="agent-1"
        driveId="drive-1"
        config={config}
        onConfigUpdate={(next) => setConfig((current) => (typeof next === 'function' ? next(current) as typeof current : next as typeof current))}
        onConfigRevalidate={vi.fn()}
        selectedProvider="openai"
        selectedModel="gpt-4o"
        onProviderChange={vi.fn()}
        onModelChange={vi.fn()}
        isProviderConfigured={() => true}
      />
    );
  });
  Harness.displayName = 'Harness';

  it('has a Dreaming switch, explained, that saves dreamEnabled through the agent config API', async () => {
    serve(response({ dreamEnabled: false, lastDream: null, recent: [] }));
    patch.mockResolvedValue({});
    const user = userEvent.setup();
    const ref = { current: null as PageAgentSettingsTabRef | null };
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <Harness ref={(instance: PageAgentSettingsTabRef | null) => { ref.current = instance; }} />
      </SWRConfig>,
    );

    await user.click(screen.getByRole('button', { name: /Dreams/ }));
    expect(screen.getByText(/tidies its Agent Memory and writes a dream journal/)).toBeInTheDocument();
    expect(screen.getByText(/Dreams use your AI credits/)).toBeInTheDocument();

    const toggle = screen.getByRole('switch', { name: 'Dreaming' });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    ref.current?.submitForm();

    await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/pages/agent-1/agent-config', { dreamEnabled: true }));
    // The Dreams section's own status is refreshed after the save (review of #3072).
    const dreamsFetches = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/api/pages/agent-1/dreams').length;
    await waitFor(() => expect(dreamsFetches()).toBeGreaterThanOrEqual(2));
  });

  it('shows the switch read-only, saying who can change it, to an editor who does not own the drive (D10)', async () => {
    serve(response({ isOwner: false, ownerName: 'Ada', lastDream: null, recent: [] }));
    const user = userEvent.setup();
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <Harness />
      </SWRConfig>,
    );

    await user.click(screen.getByRole('button', { name: /Dreams/ }));
    expect(await screen.findByText(/Only Ada can turn dreaming on or off/)).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Dreaming' })).toBeDisabled();
  });
});
