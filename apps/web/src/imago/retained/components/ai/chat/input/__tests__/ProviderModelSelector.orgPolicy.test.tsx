// @vitest-environment jsdom
import React from 'react';
import '@/imago/retained/test/setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import userEvent from '@testing-library/user-event';
import { ProviderModelSelector } from '../ProviderModelSelector';
import { fetchWithAuth, patch } from '@/imago/retained/lib/auth/auth-fetch';

vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn(), patch: vi.fn() }));

beforeEach(() => vi.resetAllMocks());

describe('ProviderModelSelector', () => {
  it('uses the drive catalog and saves a permitted pair on each provider and model change', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(Response.json({
      currentProvider: 'openai',
      currentModel: 'openai/gpt-6-luna',
      chatModels: [
        { provider: 'anthropic', id: 'anthropic/claude-opus-4.6', displayName: 'Claude Opus', requiresPaidPlan: true },
        { provider: 'anthropic', id: 'anthropic/claude-haiku-5.5', displayName: 'Claude Haiku 5.5', requiresPaidPlan: false },
        { provider: 'anthropic', id: 'anthropic/claude-haiku-4.5', displayName: 'Claude Haiku 4.5', requiresPaidPlan: false },
        { provider: 'openai', id: 'openai/gpt-6-luna', displayName: 'GPT-6 Luna', requiresPaidPlan: false },
      ],
    }));
    vi.mocked(patch)
      .mockResolvedValueOnce({ provider: 'anthropic', model: 'anthropic/claude-haiku-5.5' })
      .mockResolvedValueOnce({ provider: 'anthropic', model: 'anthropic/claude-haiku-4.5' });
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<SWRConfig value={{ provider: () => new Map() }}>
      <ProviderModelSelector driveId="drive-org" onChange={onChange} />
    </SWRConfig>);

    const provider = screen.getByRole('button', { name: /^AI Provider(?::|$)/ });
    const model = screen.getByRole('button', { name: /^Model(?::|$)/ });
    expect(await screen.findByText('GPT-6 Luna')).toBeDefined();
    expect(provider).toHaveAccessibleName('AI Provider: OpenAI');
    expect(model).toHaveAccessibleName('Model: GPT-6 Luna');
    expect(fetchWithAuth).toHaveBeenCalledWith('/api/ai/settings?view=models&driveId=drive-org');
    await user.click(provider);
    expect(screen.queryByRole('button', { name: /Ollama|Google|OpenRouter/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Anthropic' }));
    expect(patch).toHaveBeenNthCalledWith(1, '/api/ai/settings', {
      provider: 'anthropic', model: 'anthropic/claude-haiku-5.5',
    });
    expect(onChange).toHaveBeenNthCalledWith(1, 'anthropic', 'anthropic/claude-haiku-5.5');
    expect(provider).toHaveAccessibleName('AI Provider: Anthropic');
    expect(model).toHaveAccessibleName('Model: Claude Haiku 5.5');

    await user.click(model);
    expect(screen.queryByText('GPT-6 Luna')).toBeNull();
    const paidModel = screen.getByRole('button', { name: /Claude Opus.*Paid/ });
    expect(paidModel.hasAttribute('disabled')).toBe(true);
    await user.click(paidModel);
    expect(patch).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Claude Haiku 4.5' }));
    expect(patch).toHaveBeenNthCalledWith(2, '/api/ai/settings', {
      provider: 'anthropic', model: 'anthropic/claude-haiku-4.5',
    });
    expect(onChange).toHaveBeenNthCalledWith(2, 'anthropic', 'anthropic/claude-haiku-4.5');
    expect(model).toHaveAccessibleName('Model: Claude Haiku 4.5');
  });

  it('keeps the compact trigger in the composer and opens separate controls', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(Response.json({
      currentProvider: 'openai',
      currentModel: 'openai/gpt-6-luna',
      chatModels: [
        { provider: 'openai', id: 'openai/gpt-6-luna', displayName: 'GPT-6 Luna', requiresPaidPlan: false },
        { provider: 'anthropic', id: 'anthropic/claude-haiku-5.5', displayName: 'Claude Haiku 5.5', requiresPaidPlan: false },
      ],
    }));
    vi.mocked(patch).mockResolvedValueOnce({ provider: 'anthropic', model: 'anthropic/claude-haiku-5.5' });
    const user = userEvent.setup();
    render(<SWRConfig value={{ provider: () => new Map() }}><ProviderModelSelector compact /></SWRConfig>);

    const trigger = await screen.findByRole('button', { name: 'Chat model: GPT-6 Luna' });
    expect(screen.queryByRole('combobox', { name: 'AI Provider' })).toBeNull();
    await user.click(trigger);
    await user.click(screen.getByRole('combobox', { name: 'AI Provider' }));
    await user.click(await screen.findByRole('option', { name: 'Anthropic' }));
    expect(patch).toHaveBeenCalledWith('/api/ai/settings', {
      provider: 'anthropic', model: 'anthropic/claude-haiku-5.5',
    });
    expect(screen.getByRole('combobox', { name: 'Model' }).textContent).toBe('Claude Haiku 5.5');
  });

  it('shows the saved local model and uses a discovered fallback for a configured endpoint', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(Response.json({
      currentProvider: 'ollama',
      currentModel: 'llama3.2:latest',
      chatModels: [
        { provider: 'local', id: 'llama3.2:latest', displayName: 'Llama 3.2', requiresPaidPlan: false },
        { provider: 'local-compatible', id: 'loaded-lm-model', displayName: 'Loaded model', requiresPaidPlan: false },
        { provider: 'configured', id: 'azure-deployment', displayName: 'Configured model', requiresPaidPlan: false },
      ],
    }));
    vi.mocked(patch).mockResolvedValueOnce({ provider: 'azure_openai', model: 'azure-deployment' });
    const user = userEvent.setup();
    render(<SWRConfig value={{ provider: () => new Map() }}><ProviderModelSelector /></SWRConfig>);

    expect(await screen.findByText('Llama 3.2')).toBeDefined();
    await user.click(screen.getByRole('button', { name: /^AI Provider(?::|$)/ }));
    expect(screen.getByRole('button', { name: /^LM Studio/ })).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Azure OpenAI' }));
    expect(patch).toHaveBeenCalledWith('/api/ai/settings', { provider: 'azure_openai', model: 'azure-deployment' });
    expect(screen.getByRole('button', { name: /^Model(?::|$)/ }).textContent).toBe('Configured model');
  });

  it('retains a saved pair outside the drive catalog until the user picks an allowed provider', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(Response.json({
      currentProvider: 'ollama',
      currentModel: 'temporarily-offline',
      chatModels: [
        { provider: 'openai', id: 'openai/gpt-6-luna', displayName: 'GPT-6 Luna', requiresPaidPlan: false },
        { provider: 'anthropic', id: 'anthropic/claude-opus-4.6', displayName: 'Claude Opus', requiresPaidPlan: true },
      ],
    }));
    const user = userEvent.setup();
    render(<SWRConfig value={{ provider: () => new Map() }}><ProviderModelSelector driveId="drive-org" /></SWRConfig>);

    expect(await screen.findByText('temporarily-offline')).toBeDefined();
    expect(screen.getByRole('button', { name: /^Model(?::|$)/ }).hasAttribute('disabled')).toBe(true);
    await user.click(screen.getByRole('button', { name: /^AI Provider(?::|$)/ }));
    expect(screen.getByRole('button', { name: 'OpenAI' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Anthropic' })).toBeNull();
    expect(patch).not.toHaveBeenCalled();
  });
});
