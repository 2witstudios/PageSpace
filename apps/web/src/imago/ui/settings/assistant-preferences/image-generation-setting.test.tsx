// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SWRConfig } from 'swr';
import { toast } from 'sonner';
import { fetchWithAuth, patch } from '@/imago/retained/lib/auth/auth-fetch';
import { ImageGenerationSetting } from './image-generation-setting';

vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn(), patch: vi.fn() }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const MODEL = { id: 'google/gemini-flash-image', displayName: 'Gemini Flash Image' };
const SETTINGS = '/api/ai/settings?view=models';
const CATALOG = '/api/ai/image-models';
const catalog = () => Response.json({ models: [MODEL], defaultModelName: 'Automatic image' });

function mountSetting({ settings = Response.json({ isAdmin: true, imageGenerationAvailable: true }), models = catalog() }: {
  settings?: Response;
  models?: Response | Promise<Response>;
} = {}) {
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => {
    if (url === SETTINGS) return settings;
    if (url === CATALOG) return models;
    throw new Error(`Unexpected endpoint ${url}`);
  });
  return render(<SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}><ImageGenerationSetting /></SWRConfig>);
}

async function choose(name: string) {
  const trigger = await screen.findByRole('combobox', { name: 'Image model' });
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  fireEvent.click(await within(screen.getByRole('listbox')).findByRole('option', { name }));
  return trigger;
}

beforeEach(() => vi.resetAllMocks());

describe('image generation defaults', () => {
  it('updates only after the save, then lets an admin restore the automatic default', async () => {
    const save = Promise.withResolvers<unknown>();
    vi.mocked(patch).mockReturnValueOnce(save.promise).mockResolvedValueOnce({});
    mountSetting();

    const trigger = await choose(MODEL.displayName);
    expect(await screen.findByText('Saving…')).toBeVisible();
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveTextContent('Automatic image (default)');
    expect(patch).toHaveBeenCalledWith('/api/ai/settings/image-model', { imageGenerationModel: MODEL.id });
    await act(async () => { save.resolve({}); });
    await waitFor(() => expect(trigger).toHaveTextContent(MODEL.displayName));

    await choose('Automatic image (default)');
    expect(patch).toHaveBeenLastCalledWith('/api/ai/settings/image-model', { imageGenerationModel: null });
    await waitFor(() => expect(trigger).toHaveTextContent('Automatic image (default)'));
  });

  it('shows a delisted saved model and keeps it selected when a replacement fails', async () => {
    vi.mocked(patch).mockRejectedValueOnce(new Error('Save failed'));
    mountSetting({
      settings: Response.json({ isAdmin: true, imageGenerationAvailable: true, imageGenerationModel: 'retired' }),
    });

    const trigger = await choose(MODEL.displayName);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to update image model'));
    expect(trigger).toHaveTextContent('Saved model unavailable');
    expect(trigger).toBeEnabled();
  });

  it('disables the selector while loading and explains an empty catalog', async () => {
    const loading = Promise.withResolvers<Response>();
    mountSetting({ models: loading.promise });

    const trigger = await screen.findByRole('combobox', { name: 'Image model' });
    expect(trigger).toBeDisabled();
    await act(async () => { loading.resolve(Response.json({ models: [], defaultModelName: null })); });
    expect(await screen.findByText('No image models available.')).toBeVisible();
    expect(trigger).toHaveTextContent('Automatic (default)');
  });

  it('shows the saved model read-only for a non-admin', async () => {
    mountSetting({ settings: Response.json({ isAdmin: false, imageGenerationAvailable: true, imageGenerationModel: MODEL.id }) });
    expect(await screen.findByText(MODEL.displayName)).toBeVisible();
    expect(screen.getByText('Editable by administrators')).toBeVisible();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('shows the automatic label when a saved model and catalog default are unavailable', async () => {
    mountSetting({
      settings: Response.json({ isAdmin: false, imageGenerationAvailable: true, imageGenerationModel: 'retired' }),
      models: Response.json({ models: [], defaultModelName: null }),
    });
    expect(await screen.findByText('Automatic')).toBeVisible();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('skips the image catalog if generation is unavailable', async () => {
    mountSetting({ settings: Response.json({ imageGenerationAvailable: false }) });
    expect(await screen.findByText('Image generation is unavailable.')).toBeVisible();
    expect(fetchWithAuth).not.toHaveBeenCalledWith(CATALOG);
  });

  it.each(['settings', 'catalog'] as const)('reports an error when the %s request fails', async (request) => {
    const failure = new Response(null, { status: 503 });
    mountSetting(request === 'settings' ? { settings: failure } : { models: failure });
    expect(await screen.findByText('Could not load image models.')).toBeVisible();
    expect(screen.queryByRole('combobox')).toBeNull();
  });
});
