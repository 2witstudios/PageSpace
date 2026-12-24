// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const api = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), post: vi.fn(), del: vi.fn(), clearCSRFToken: vi.fn(), refreshAuthSession: vi.fn(), clearSessionCache: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => api);

import { useDraft as useRetainedDraft } from '@/imago/retained/hooks/useDraft';
import { ReloadForNewPerson } from '@/imago/lib/auth/reload-for-new-person';
import { useAuthStore } from '@/stores/useAuthStore';

const sent = () => api.fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'PUT' || init?.method === 'DELETE');
const signIn = (id: string) => useAuthStore.getState().setUser({ id, name: id, email: null });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  useAuthStore.setState({ user: null, isAuthenticated: false });
  api.fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ content: null }) });
});
afterEach(() => vi.clearAllMocks());

describe('typed on a page loaded for one person, before the session has named anyone', () => {
  const reload = vi.fn();
  const field = (viewerId: string) => renderHook(() => useRetainedDraft('ai:c1'), {
    wrapper: ({ children }: { children: ReactNode }) => <ReloadForNewPerson viewerId={viewerId} reload={reload}>{children}</ReloadForNewPerson>,
  });
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  const wait = () => act(async () => { await vi.advanceTimersByTimeAsync(5000); });

  // First in this file on purpose: nobody has signed in here yet, so nothing but the page says whose text it is.
  it('should leave nothing and load the page anew when the session names someone else', async () => {
    const { result } = field('ada');
    act(() => result.current.setDraft('from Ada'));
    act(() => signIn('ben'));
    await wait();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(JSON.stringify({ ...localStorage })).not.toContain('from Ada');
    expect(sent()).toEqual([]);
    // What is still typed until the page is gone.
    act(() => result.current.setDraft('from Ada, more'));
    await wait();
    expect(JSON.stringify({ ...localStorage })).not.toContain('from Ada');
    expect(sent()).toEqual([]);
  });

  it('should reach their account when the session check fails first and succeeds later', async () => {
    const check = vi.fn().mockRejectedValueOnce(new TypeError('offline'));
    vi.stubGlobal('fetch', check);
    const { result } = field('ben');
    act(() => result.current.setDraft('from Ben'));
    await act(async () => { await useAuthStore.getState().loadSession(true); });
    await wait();
    expect(check).toHaveBeenCalledTimes(1);
    // Classic shows no field in this state at all (Layout.shell-entrance.test.tsx).
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false });
    expect(sent()).toEqual([]);
    check.mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'ben', name: 'Ben', email: null }) });
    await act(async () => { await useAuthStore.getState().loadSession(true); });
    await wait();
    expect(sent().map(([, init]) => [init.method, JSON.parse(init.body)])).toEqual([['PUT', expect.objectContaining({ content: 'from Ben' })]]);
    expect(result.current.draft).toBe('from Ben');
    expect(reload).not.toHaveBeenCalled();
  });
});
