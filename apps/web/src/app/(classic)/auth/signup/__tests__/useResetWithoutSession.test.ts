// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({ usesBearer: vi.fn(), getStoredSession: vi.fn() }));
vi.mock('@/lib/auth/platform-storage', () => ({ getPlatformStorage: () => storage }));

import { useAuthStore } from '@/stores/useAuthStore';
import { useResetWithoutSession } from '../useResetWithoutSession';

const ada = { id: 'u1', name: 'Ada', email: null };
const answerWith = (status: number) => vi.spyOn(globalThis, 'fetch').mockResolvedValue({ status, ok: status < 400 } as Response);
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  storage.usesBearer.mockReturnValue(false);
  storage.getStoredSession.mockResolvedValue(null);
  useAuthStore.setState({ user: ada, isAuthenticated: true });
  localStorage.setItem('drive-storage', 'Plans');
  localStorage.setItem('imago:tabs:d1', 'open tabs');
});
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

describe('opening the sign-up page', () => {
  it('should reset the client when there is no session, and keep the open tabs', async () => {
    answerWith(401);
    renderHook(() => useResetWithoutSession());
    await vi.waitFor(() => expect(useAuthStore.getState().user).toBeNull());
    expect(localStorage.getItem('drive-storage')).toBeNull();
    expect(localStorage.getItem('imago:tabs:d1')).toBe('open tabs');
  });

  it.each([['there is a session', 200], ['the server fails', 500], ['the server is busy', 429]])('should change nothing when %s', async (_name, status) => {
    const fetch = answerWith(status);
    renderHook(() => useResetWithoutSession());
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    await settle();
    expect(useAuthStore.getState().user?.id).toBe('u1');
    expect(localStorage.getItem('drive-storage')).toBe('Plans');
  });

  it('should change nothing when the server cannot be reached', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    renderHook(() => useResetWithoutSession());
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    await settle();
    expect(useAuthStore.getState().user?.id).toBe('u1');
  });

  it('should ask with the token of an app that keeps one', async () => {
    storage.usesBearer.mockReturnValue(true);
    storage.getStoredSession.mockResolvedValue({ sessionToken: 'kept' });
    const fetch = answerWith(200);
    renderHook(() => useResetWithoutSession());
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(fetch.mock.calls[0][1]?.headers).toEqual({ Authorization: 'Bearer kept' });
  });

  it('should change nothing when the page was left before the answer', async () => {
    let answer!: (response: Response) => void;
    const fetch = vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const { unmount } = renderHook(() => useResetWithoutSession());
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    unmount();
    answer({ status: 401 } as Response);
    await settle();
    expect(useAuthStore.getState().user?.id).toBe('u1');
  });
});
