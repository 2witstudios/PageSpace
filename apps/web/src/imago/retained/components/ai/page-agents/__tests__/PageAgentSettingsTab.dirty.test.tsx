// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { forwardRef, useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import PageAgentSettingsTab, { type PageAgentSettingsTabRef } from '@/imago/retained/components/ai/page-agents/PageAgentSettingsTab';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: vi.fn(),
  patch: vi.fn(),
}));

vi.mock('@/lib/ai/shared/hooks/useModelSettings', () => ({
  useModelSettings: () => ({
    data: { chatModels: [
      { provider: 'openai', id: 'openai/gpt-6-luna', displayName: 'GPT-6 Luna' },
      { provider: 'openai', id: 'openai/gpt-5.4-nano', displayName: 'GPT-5.4 Nano' },
      { provider: 'anthropic', id: 'anthropic/claude-haiku-5.5', displayName: 'Claude Haiku 5.5' },
    ] },
  }),
}));

vi.mock('@/lib/ai/shared/hooks/useAgentMembership', () => ({
  useAgentMembership: () => ({
    membership: null,
    membershipUserRole: 'MEMBER',
    driveRoles: [],
    updateRole: vi.fn(),
    isSaving: false,
  }),
}));

vi.mock('@/components/ai/page-agents/AgentDrivesCard', () => ({
  AgentDrivesCard: () => <div>Agent drives</div>,
}));

vi.mock('@/imago/retained/components/ai/page-agents/AgentIntegrationsPanel', () => ({
  AgentIntegrationsPanel: () => <div>Integration connections</div>,
}));

interface HarnessAgentConfig {
  systemPrompt: string;
  enabledTools: string[] | null;
  availableTools: Array<{ name: string; description: string }>;
  // Optional — matches PageAgentSettingsTab's own AgentConfig shape, where
  // these (and everything past them) are optional.
  aiProvider?: string;
  aiModel?: string;
}

const initialConfig: HarnessAgentConfig = {
  systemPrompt: '',
  enabledTools: [],
  availableTools: [],
  aiProvider: 'openai',
  aiModel: 'openai/gpt-6-luna',
};

beforeEach(() => {
  vi.clearAllMocks();
});

/**
 * Mirrors how a real host (AgentPageView/AgentPanes) actually wires this
 * component — `selectedProvider`/`config` are host-owned state, not inert
 * mocks: `onProviderChange` is `setSelectedProvider`, and `onConfigUpdate`
 * is `setConfig` (accepts the same updater-function form `onSubmit` calls
 * it with, exactly like `useAgentConfig`'s real `setConfig`). Passing bare
 * `vi.fn()`s here would skip every re-render a real save actually causes in
 * production, making this an unfaithful re-creation of the bug.
 */
const Harness = forwardRef<PageAgentSettingsTabRef, {
  onDirtyChange: (isDirty: boolean) => void;
  initial?: HarnessAgentConfig;
}>(
  ({ onDirtyChange, initial = initialConfig }, ref) => {
    const [config, setConfig] = useState(initial);
    const [selectedProvider, setSelectedProvider] = useState('openai');
    const [selectedModel, setSelectedModel] = useState('openai/gpt-6-luna');
    return (
      <PageAgentSettingsTab
        ref={ref}
        pageId="agent-1"
        driveId="drive-1"
        config={config}
        onConfigUpdate={(next) => setConfig((current) => (typeof next === 'function' ? next(current) : next))}
        onConfigRevalidate={vi.fn()}
        selectedProvider={selectedProvider}
        selectedModel={selectedModel}
        onProviderChange={setSelectedProvider}
        onModelChange={setSelectedModel}
        isProviderConfigured={() => true}
        onDirtyChange={onDirtyChange}
      />
    );
  },
);
Harness.displayName = 'Harness';

describe('PageAgentSettingsTab saved tools', () => {
  it('given an agent holding a saved tool, should show it ticked and keep it on Select All', async () => {
    const user = userEvent.setup();
    const { patch } = await import('@/lib/auth/auth-fetch');
    (patch as ReturnType<typeof vi.fn>).mockResolvedValue({});
    const { container } = render(<Harness onDirtyChange={vi.fn()} initial={{
      ...initialConfig, enabledTools: ['tool__quote_job'], availableTools: [{ name: 'read_sheet', description: 'Read a sheet' }],
    }} />);
    await user.click(screen.getByRole('button', { name: /^tools/i }));
    expect(screen.getByRole('checkbox', { name: /tool__quote_job/ }).getAttribute('aria-checked')).toBe('true');

    await user.click(screen.getByRole('button', { name: 'Select All' }));
    fireEvent.submit(container.querySelector('form')!);
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect((patch as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({ enabledTools: ['read_sheet', 'tool__quote_job'] });
  });
});

describe('PageAgentSettingsTab dirty tracking', () => {
  it('shows the effective pair when the stored override is incomplete', async () => {
    const user = userEvent.setup();
    const onDirtyChange = vi.fn();
    render(<Harness onDirtyChange={onDirtyChange} initial={{ ...initialConfig, aiProvider: 'ollama', aiModel: undefined }} />);
    await user.click(screen.getByRole('button', { name: /behavior/i }));

    expect(screen.getByRole('combobox', { name: 'AI Provider' }).textContent).toBe('OpenAI');
    expect(screen.getByRole('combobox', { name: 'Model' }).textContent).toBe('GPT-6 Luna');
    expect(onDirtyChange).not.toHaveBeenCalledWith(true);
  });

  it('reports dirty when only the chat model is changed without editing other fields', async () => {
    const user = userEvent.setup();
    const onDirtyChange = vi.fn();

    render(<Harness onDirtyChange={onDirtyChange} />);
    await user.click(screen.getByRole('button', { name: /behavior/i }));

    expect(onDirtyChange).not.toHaveBeenCalledWith(true);

    await user.click(screen.getByRole('combobox', { name: 'Model' }));
    expect(screen.queryByRole('option', { name: 'Claude Haiku 5.5' })).toBeNull();
    await user.click(await screen.findByRole('option', { name: 'GPT-5.4 Nano' }));

    expect(onDirtyChange).toHaveBeenCalledWith(true);
  });

  it('saves a provider change with its scoped default through the agent configuration API', async () => {
    const user = userEvent.setup();
    const onDirtyChange = vi.fn();

    const { patch } = await import('@/lib/auth/auth-fetch');
    (patch as ReturnType<typeof vi.fn>).mockResolvedValue({});

    const { container } = render(<Harness onDirtyChange={onDirtyChange} />);
    await user.click(screen.getByRole('button', { name: /behavior/i }));

    await user.click(screen.getByRole('combobox', { name: 'AI Provider' }));
    await user.click(await screen.findByRole('option', { name: 'Anthropic' }));
    expect(screen.getByRole('combobox', { name: 'Model' }).textContent).toBe('Claude Haiku 5.5');
    expect(onDirtyChange).toHaveBeenCalledWith(true);

    onDirtyChange.mockClear();
    // Submit the real <form> (same handleSubmit(onSubmit) the ref's
    // submitForm() also calls) via a real DOM event.
    fireEvent.submit(container.querySelector('form')!);

    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        '/api/pages/agent-1/agent-config',
        expect.objectContaining({ aiProvider: 'anthropic', aiModel: 'anthropic/claude-haiku-5.5' }),
      ),
    );
    await waitFor(() => expect(onDirtyChange).toHaveBeenCalledWith(false));
  });
});
