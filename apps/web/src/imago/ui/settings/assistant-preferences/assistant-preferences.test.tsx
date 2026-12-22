// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SWRConfig } from 'swr';
import { AssistantPreferences } from './assistant-preferences';
import { fetchWithAuth } from '@/imago/retained/lib/auth/auth-fetch';
import { useAssistantSettingsStore } from '@/imago/retained/stores/useAssistantSettingsStore';

vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn(), patch: vi.fn() }));

describe('AssistantPreferences', () => {
  it('shows the shared switches and both model defaults together', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async (url) => url === '/api/ai/image-models'
      ? Response.json({ models: [], defaultModelName: 'Gemini Flash Image' })
      : Response.json({
        currentProvider: 'openai',
        currentModel: 'openai/gpt-6-luna',
        chatModels: [{ id: 'openai/gpt-6-luna', displayName: 'GPT-6 Luna', provider: 'openai', requiresPaidPlan: false }],
        imageGenerationAvailable: true,
        imageGenerationModel: null,
        isAdmin: false,
      }));
    render(<SWRConfig value={{ provider: () => new Map() }}><AssistantPreferences /></SWRConfig>);

    const webSearch = screen.getByRole('switch', { name: 'Web search' });
    const wasEnabled = webSearch.getAttribute('aria-checked') === 'true';
    fireEvent.click(webSearch);
    expect(useAssistantSettingsStore.getState().webSearchEnabled).toBe(!wasEnabled);
    expect(screen.getAllByRole('switch')).toHaveLength(3);
    expect(screen.getByRole('combobox', { name: 'AI Provider' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Model' })).toBeInTheDocument();
    expect(await screen.findByText('GPT-6 Luna')).toBeInTheDocument();
    expect(await screen.findByText('Gemini Flash Image')).toBeInTheDocument();
  });
});
