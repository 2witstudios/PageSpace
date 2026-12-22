// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver =
  ResizeObserverStub as unknown as typeof ResizeObserver;

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

vi.mock('@/lib/auth/magic-link-platform-fields', () => ({
  getMagicLinkPlatformFields: vi.fn(async () => ({})),
}));

vi.mock('@/lib/capacitor-bridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/capacitor-bridge')>()),
  isCapacitorApp: () => false,
}));

import { MagicLinkForm } from '../MagicLinkForm';

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const mockSendResponse = (sendResponse: Response) => {
  const fetchSpy = vi.fn(async (url: string | URL | Request) => {
    const u = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
    if (u.includes('/api/auth/login-csrf')) return jsonResponse(200, { csrfToken: 'csrf' });
    if (u.includes('/api/auth/magic-link/send')) return sendResponse;
    throw new Error(`Unexpected fetch: ${u}`);
  });
  global.fetch = fetchSpy as unknown as typeof fetch;
  return fetchSpy;
};

async function submitValidForm() {
  await userEvent.type(screen.getByLabelText(/email/i), 'lena@studio.example');
  await userEvent.click(screen.getByLabelText(/i agree/i));
  await userEvent.click(screen.getByRole('button', { name: /sign-in link/i }));
}

describe('MagicLinkForm — v3 (Imago enabled)', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_IMAGO_V3_AUTH', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('given a successful send, should show "Check your email" as the page h1 with the cooldown resend and "Try a different email"', async () => {
    mockSendResponse(jsonResponse(200, { message: 'sent' }));
    render(<MagicLinkForm />);

    await submitValidForm();

    expect(await screen.findByRole('heading', { level: 1, name: 'Check your email' })).toBeInTheDocument();
    expect(screen.getByText(/We sent a sign-in link to/i)).toHaveTextContent('lena@studio.example');
    expect(screen.getByText(/expires in 5 minutes/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resend in 60s' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /try a different email/i })).toBeEnabled();
  });

  it('given a rate-limited send (429), should show the role=alert message with the submit disabled', async () => {
    mockSendResponse(jsonResponse(429, { retryAfter: 60 }));
    render(<MagicLinkForm />);

    await submitValidForm();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Too many requests. Please try again in 1 minute.');
    expect(screen.getByRole('button', { name: /sign-in link/i })).toBeDisabled();
  });

  it('given a rate-limited send, should keep the submit disabled while the retry countdown runs', async () => {
    mockSendResponse(jsonResponse(429, { retryAfter: 5 }));
    render(<MagicLinkForm />);

    await submitValidForm();

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /sign-in link/i })).toBeDisabled();
  });

  it('given a resend in flight, should keep the confirmation on screen and never report leaving it', async () => {
    let sends = 0;
    let finishResend: (r: Response) => void = () => {};
    global.fetch = vi.fn(async (url: string | URL | Request) => {
      const u = String(url instanceof Request ? url.url : url);
      if (u.includes('/api/auth/login-csrf')) return jsonResponse(200, { csrfToken: 'csrf' });
      sends += 1;
      if (sends === 1) return jsonResponse(200, { message: 'sent' });
      return new Promise<Response>((resolve) => { finishResend = resolve; });
    }) as unknown as typeof fetch;
    const onSentChange = vi.fn();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(<MagicLinkForm onSentChange={onSentChange} />);
      await user.type(screen.getByLabelText(/email/i), 'lena@studio.example');
      await user.click(screen.getByLabelText(/i agree/i));
      await user.click(screen.getByRole('button', { name: /sign-in link/i }));
      await screen.findByRole('heading', { name: 'Check your email' });
      for (let i = 0; i < 61; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      onSentChange.mockClear();

      await user.click(screen.getByRole('button', { name: /^resend/i }));
      await waitFor(() => expect(sends).toBe(2));

      expect(screen.getByRole('heading', { name: 'Check your email' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^resend/i })).toBeDisabled();
      expect(screen.getByRole('button', { name: /try a different email/i })).toBeDisabled();
      expect(onSentChange).not.toHaveBeenCalledWith(false);

      await act(async () => { finishResend(jsonResponse(200, { message: 'sent' })); });
      expect(await screen.findByRole('button', { name: 'Resend in 60s' })).toBeDisabled();
    } finally {
      vi.useRealTimers();
    }
  });
});
