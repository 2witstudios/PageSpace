// @vitest-environment jsdom
import '@/retained/test/setup';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { ProviderModelSelector } from '../ProviderModelSelector';
import { fetchWithAuth, patch } from '@/retained/lib/auth/auth-fetch';

vi.mock('@/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn(), patch: vi.fn() }));

describe('ProviderModelSelector', () => {
  it.each([
    ['openai', 'openai/gpt-6-luna', 'GPT-6 Luna', 'openai'],
    ['local', 'llama3.2:latest', 'Llama 3.2', 'ollama'],
  ])('shows the server-scoped choice and saves a model by its selection pair', async (provider, id, displayName, routedProvider) => {
    vi.mocked(patch).mockResolvedValueOnce({ provider: routedProvider, model: id });
    vi.mocked(fetchWithAuth).mockResolvedValueOnce(Response.json({
      chatModels: [{ provider, id, displayName, requiresPaidPlan: false }],
    }));
    const onChange = vi.fn();
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <ProviderModelSelector driveId="drive-org" onChange={onChange} />
      </SWRConfig>,
    );
    expect(fetchWithAuth).toHaveBeenCalledWith('/api/ai/settings?view=models&driveId=drive-org');
    fireEvent.click(screen.getByRole('button', { name: 'Chat model' }));
    fireEvent.click(await screen.findByRole('button', { name: displayName }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(routedProvider, id));
    expect(patch).toHaveBeenCalledWith('/api/ai/settings', { provider, model: id });
    expect(screen.queryByText(/Ollama|OpenAI/)).toBeNull();
  });
});
