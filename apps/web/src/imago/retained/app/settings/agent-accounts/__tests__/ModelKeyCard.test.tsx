// @vitest-environment jsdom
/**
 * The "Use your own OpenRouter key" card (ADR 0009). A save must never be silent: the button shows it is saving from
 * the click, every outcome (stored, refused, failed, no answer) shows a toast, and the outcome also stays on the card
 * so a toast that disappears before it is read still leaves an answer behind.
 */
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';

afterEach(cleanup);
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  put: vi.fn(),
  del: vi.fn(),
  toast: { loading: vi.fn(() => 'toast_1'), success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/auth/auth-fetch', () => {
  class ApiRequestError extends Error {
    constructor(message: string, readonly status: number, readonly body?: unknown) {
      super(message);
    }
  }
  return { fetchWithAuth: mocks.fetchWithAuth, put: mocks.put, del: mocks.del, ApiRequestError };
});
vi.mock('sonner', () => ({ toast: mocks.toast }));

import { ModelKeyCard } from '@/app/(classic)/settings/agent-accounts/ModelKeyCard';
import { ApiRequestError } from '@/lib/auth/auth-fetch';

const KEY = 'sk-or-v1-0123456789abcdef0123456789abcdef';

async function renderEnabled(saveTimeoutMs?: number) {
  mocks.fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ enabled: true, available: true, key: null }) });
  render(saveTimeoutMs === undefined ? <ModelKeyCard /> : <ModelKeyCard saveTimeoutMs={saveTimeoutMs} />);
  const input = await screen.findByLabelText('OpenRouter API key');
  fireEvent.change(input, { target: { value: KEY } });
  return input;
}

const save = () => fireEvent.click(screen.getByRole('button', { name: /save/i }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.toast.loading.mockReturnValue('toast_1');
});

describe('ModelKeyCard save', () => {
  it('given a click, should show the saving state and a toast at once, before the server answers', async () => {
    mocks.put.mockReturnValue(new Promise(() => undefined));
    await renderEnabled();
    save();
    expect({ button: screen.getByRole('button', { name: /saving/i }).hasAttribute('disabled'), toast: mocks.toast.loading.mock.calls.length }).toEqual({ button: true, toast: 1 });
  });

  it('given the key stored and verified, should replace the saving toast with success', async () => {
    mocks.put.mockResolvedValue({ key: { id: 'k', createdAt: 1, lastUsedAt: null, status: 'active' }, verified: true });
    await renderEnabled();
    save();
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith(expect.stringContaining('OpenRouter accepted your key'), { id: 'toast_1' }));
  });

  it('given the plane unavailable (503), should replace the saving toast with the error and keep it on the card', async () => {
    mocks.put.mockRejectedValue(new ApiRequestError('plane_unavailable', 503, { error: 'plane_unavailable' }));
    await renderEnabled();
    save();
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Your key could not be stored right now. Try again in a moment.', { id: 'toast_1' }));
    expect(screen.getByRole('alert').textContent).toContain('could not be stored right now');
    expect(screen.getByRole('button', { name: /^save$/i }).hasAttribute('disabled')).toBe(false);
  });

  it('given an answer that is not an API error (network down, proxy page), should still say the key was not saved', async () => {
    mocks.put.mockRejectedValue(new TypeError('Failed to fetch'));
    await renderEnabled();
    save();
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Your key could not be saved.', { id: 'toast_1' }));
    expect(screen.getByRole('alert').textContent).toContain('could not be saved');
  });

  it('given no answer at all, should give up after the client timeout, say so, and let the person try again', async () => {
    mocks.put.mockImplementation((_url: string, _body: unknown, options?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })),
    );
    await renderEnabled(20);
    save();
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith(expect.stringContaining('taking too long'), { id: 'toast_1' }));
    expect(screen.getByRole('button', { name: /^save$/i }).hasAttribute('disabled')).toBe(false);
  });
});
