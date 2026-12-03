// @vitest-environment jsdom
import '@/retained/test/setup';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import userEvent from '@testing-library/user-event';
import { ProviderModelSelector } from '../ProviderModelSelector';
import { fetchWithAuth, patch } from '@/retained/lib/auth/auth-fetch';

vi.mock('@/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn(), patch: vi.fn() }));

describe('ProviderModelSelector', () => {
  it('browses the saved family by default and switches families without saving a model', async () => {
    vi.mocked(patch).mockClear();
    vi.mocked(fetchWithAuth).mockResolvedValueOnce(Response.json({
      currentProvider: 'openai',
      currentModel: 'openai/gpt-6-luna',
      chatModels: [
        { provider: 'anthropic', id: 'anthropic/claude-haiku-5.5', displayName: 'Claude Haiku 5.5', requiresPaidPlan: false },
        { provider: 'openai', id: 'openai/gpt-6-luna', displayName: 'GPT-6 Luna', requiresPaidPlan: false },
        { provider: 'openai', id: 'openai/gpt-6-luna-pro', displayName: 'GPT-6 Luna Pro', requiresPaidPlan: true },
      ],
    }));
    const user = userEvent.setup();
    render(<SWRConfig value={{ provider: () => new Map() }}><ProviderModelSelector driveId="drive-org" /></SWRConfig>);

    await user.click(await screen.findByRole('button', { name: 'Chat model: GPT-6 Luna' }));
    expect(screen.getByRole('tab', { name: 'OpenAI', selected: true })).toBeDefined();
    expect(screen.queryByRole('tab', { name: /Ollama|Google|OpenRouter/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'GPT-6 Luna' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /GPT-6 Luna Pro.*Paid plan/ }).hasAttribute('disabled')).toBe(true);
    expect(screen.queryByRole('button', { name: 'Claude Haiku 5.5' })).toBeNull();

    const openAI = screen.getByRole('tab', { name: 'OpenAI' });
    openAI.focus();
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByRole('tab', { name: 'Anthropic', selected: true })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Claude Haiku 5.5' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'GPT-6 Luna' })).toBeNull();
    expect(patch).not.toHaveBeenCalled();

    const search = screen.getByRole('textbox', { name: 'Search models' });
    await user.type(search, 'openai/gpt-6-luna');
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByRole('button', { name: /^GPT-6 Luna · OpenAI$/ })).toBeDefined();
    expect(screen.queryByRole('button', { name: /Claude Haiku/ })).toBeNull();
    await user.clear(search);
    expect(screen.getByRole('tab', { name: 'Anthropic', selected: true })).toBeDefined();
    expect(patch).not.toHaveBeenCalled();

    await user.type(search, 'GPT-6 Luna Pro');
    expect(screen.getByRole('button', { name: /GPT-6 Luna Pro.*Paid plan/ }).hasAttribute('disabled')).toBe(true);
    expect(patch).not.toHaveBeenCalled();
    await user.clear(search);
    await user.type(search, 'claude-haiku');
    vi.mocked(patch).mockResolvedValueOnce({ provider: 'anthropic', model: 'anthropic/claude-haiku-5.5' });
    await user.click(screen.getByRole('button', { name: 'Claude Haiku 5.5 · Anthropic' }));
    expect(patch).toHaveBeenCalledWith('/api/ai/settings', { provider: 'anthropic', model: 'anthropic/claude-haiku-5.5' });
  });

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
    const familyName = provider === 'local' ? 'Local models' : 'OpenAI';
    expect(await screen.findByRole('tab', { name: familyName, selected: true })).toBeDefined();
    expect(screen.queryByText(/Ollama|LM Studio|OpenRouter/)).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: displayName }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(routedProvider, id));
    expect(patch).toHaveBeenCalledWith('/api/ai/settings', { provider, model: id });
    expect(screen.queryByText(/Ollama|OpenAI/)).toBeNull();
  });
});
