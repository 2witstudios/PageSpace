// @vitest-environment jsdom
import '@/test/imago-setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';

const server = vi.hoisted(() => ({ pending: new Map<string, (value: string | null | undefined) => void>() }));
vi.mock('@/lib/draft/draft.io', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/draft/draft.io')>()),
  fetchDraft: vi.fn((key: string) => new Promise<string | null | undefined>((resolve) => server.pending.set(key, resolve))),
  saveDraft: vi.fn(async () => {}),
  deleteDraft: vi.fn(async () => {}),
}));

const { useDraft } = await import('./useDraft');
const { useAuthStore } = await import('@/stores/useAuthStore');
const { fetchDraft, saveDraft, deleteDraft } = await import('@/lib/draft/draft.io');
const { LAST_USER_KEY } = await import('@/lib/auth/clear-user-stores');
const { ReloadForNewPerson } = await import('@/imago/lib/auth/reload-for-new-person');

const signIn = (id: string) => act(() => useAuthStore.getState().setUser({ id, name: id, email: null }));
const forgetSession = () => act(() => useAuthStore.setState({ user: null }));
/** The page as the shell loads it for one person. */
const pageOf = (viewerId: string) => ({
  wrapper: ({ children }: { children: ReactNode }) => <ReloadForNewPerson viewerId={viewerId} reload={() => {}}>{children}</ReloadForNewPerson>,
});
const afterTheDebounce = () => new Promise((resolve) => setTimeout(resolve, 450));

const answer = async (key: string, value: string | null | undefined) => {
  await act(async () => server.pending.get(key)?.(value));
};

beforeEach(() => {
  // What the test before left waiting for Ada goes out now, not into this one.
  useAuthStore.getState().setUser({ id: 'ada', name: 'Ada', email: null });
  localStorage.clear();
  server.pending.clear();
  vi.clearAllMocks();
  useAuthStore.getState().setUser({ id: 'ada', name: 'Ada', email: null });
});

describe('useDraft', () => {
  it('fills an empty draft from the server', async () => {
    const { result } = renderHook(() => useDraft('ai:c1'));
    await answer('ai:c1', 'from another device');
    expect(result.current.draft).toBe('from another device');
  });

  it("drops a late server draft for a key it has moved off, instead of filling the new key's composer", async () => {
    const { result, rerender } = renderHook(({ key }) => useDraft(key), { initialProps: { key: 'ai:c1' } });
    rerender({ key: 'ai:c2' });
    await answer('ai:c1', 'meant for the first conversation');
    expect(result.current.draft).toBe('');
  });

  it('does not restore the server draft after the draft was sent (cleared) before the read came back', async () => {
    const { result } = renderHook(() => useDraft('ai:c1'));
    act(() => result.current.setDraft('typed'));
    act(() => result.current.setDraft(''));
    await answer('ai:c1', 'typed');
    expect(result.current.draft).toBe('');
  });

  it('takes an updater, applied to the latest draft', () => {
    const { result } = renderHook(() => useDraft('ai:c1'));
    act(() => result.current.setDraft('hello'));
    act(() => result.current.setDraft((current) => `${current} world`));
    expect(result.current.draft).toBe('hello world');
  });

  it('given text for a place the field has moved off, stores it there and leaves the field alone', async () => {
    const { result, rerender } = renderHook(({ key }) => useDraft(key), { initialProps: { key: 'ai:c1' } });
    const putBackInFirst = result.current.setDraft;
    rerender({ key: 'ai:c2' });
    act(() => result.current.setDraft('typing in the second'));
    act(() => putBackInFirst((current) => `${current}could not be sent`));
    expect(result.current.draft).toBe('typing in the second');
    expect(saveDraft).toHaveBeenCalledWith('ai:c1', 'could not be sent');
    rerender({ key: 'ai:c1' });
    expect(result.current.draft).toBe('could not be sent');
  });
});

describe('useDraft, before the browser has asked who is signed in', () => {
  beforeEach(() => {
    forgetSession();
    localStorage.clear();
  });

  it('keeps what was typed when the field goes away and comes back', () => {
    const first = renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    act(() => first.result.current.setDraft('half a thought'));
    first.unmount();
    expect(renderHook(() => useDraft('ai:c1'), pageOf('ada')).result.current.draft).toBe('half a thought');
  });

  it('keeps what was typed when the field moves to another conversation and back', () => {
    const { result, rerender } = renderHook(({ key }) => useDraft(key), { initialProps: { key: 'ai:c1' }, ...pageOf('ada') });
    act(() => result.current.setDraft('half a thought'));
    rerender({ key: 'ai:c2' });
    expect(result.current.draft).toBe('');
    rerender({ key: 'ai:c1' });
    expect(result.current.draft).toBe('half a thought');
  });

  it('saves it to their account once the session names them, and not before', async () => {
    const { result } = renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    act(() => result.current.setDraft('half a thought'));
    await afterTheDebounce();
    expect(saveDraft).not.toHaveBeenCalled();
    signIn('ada');
    await afterTheDebounce();
    expect(saveDraft).toHaveBeenCalledWith('ai:c1', 'half a thought');
    expect(result.current.draft).toBe('half a thought');
  });

  it('fills an untouched field from their account once the session names them', async () => {
    const { result } = renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    expect(fetchDraft).not.toHaveBeenCalled();
    signIn('ada');
    await answer('ai:c1', 'from another device');
    expect(result.current.draft).toBe('from another device');
  });

  it('keeps nothing in this browser once another tab has signed someone else in', () => {
    localStorage.setItem(LAST_USER_KEY, 'ben');
    const { result } = renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    act(() => result.current.setDraft('from Ada'));
    expect(JSON.stringify({ ...localStorage })).not.toContain('from Ada');
  });
});

describe('useDraft, when the session expires and the same person comes back', () => {
  it('leaves a draft that came from their account where it is', async () => {
    const { result } = renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    await answer('ai:c1', 'from another device');
    forgetSession();
    expect(result.current.draft).toBe('from another device');
  });

  it('does not delete their account’s draft again for a message sent before', async () => {
    const { result } = renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    act(() => result.current.setDraft('sent'));
    act(() => result.current.clearDraft());
    expect(deleteDraft).toHaveBeenCalledTimes(1);
    forgetSession();
    signIn('ada');
    expect(deleteDraft).toHaveBeenCalledTimes(1);
  });
});

describe('useDraft, left behind before the session has named anyone', () => {
  beforeEach(() => {
    forgetSession();
    localStorage.clear();
  });

  it('reaches their account from a conversation they moved off', async () => {
    const { result, rerender } = renderHook(({ key }) => useDraft(key), { initialProps: { key: 'ai:c1' }, ...pageOf('ada') });
    act(() => result.current.setDraft('half a thought'));
    rerender({ key: 'ai:c2' });
    await afterTheDebounce();
    signIn('ada');
    await afterTheDebounce();
    expect(vi.mocked(saveDraft).mock.calls).toEqual([['ai:c1', 'half a thought']]);
  });

  it('reaches it after a reload too', async () => {
    // As a page that was reloaded leaves it: stored here, not in their account.
    localStorage.setItem('draft:ada:ai:c1', 'half a thought');
    localStorage.setItem('draft:ada:unsent:ai:c1', '1');
    renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    signIn('ada');
    await answer('ai:c1', null);
    await afterTheDebounce();
    expect(vi.mocked(saveDraft).mock.calls).toEqual([['ai:c1', 'half a thought']]);
    expect(localStorage.getItem('draft:ada:unsent:ai:c1')).toBeNull();
  });

  it('does not replace a newer draft in their account after a reload', async () => {
    localStorage.setItem('draft:ada:ai:c1', 'half a thought');
    localStorage.setItem('draft:ada:unsent:ai:c1', '1');
    const { result } = renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    signIn('ada');
    await answer('ai:c1', 'newer, from the phone');
    await afterTheDebounce();
    expect(saveDraft).not.toHaveBeenCalled();
    expect(result.current.draft).toBe('half a thought');
    act(() => result.current.setDraft('half a thought, and more'));
    await afterTheDebounce();
    expect(vi.mocked(saveDraft).mock.calls).toEqual([['ai:c1', 'half a thought, and more']]);
  });
});

describe('useDraft, when their account cannot be read', () => {
  beforeEach(() => {
    localStorage.setItem('draft:ada:ai:c1', 'older, from here');
    localStorage.setItem('draft:ada:unsent:ai:c1', '1');
  });

  it('keeps this browser’s unsent text and replaces nothing in the account', async () => {
    const { result } = renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    await answer('ai:c1', undefined);
    await afterTheDebounce();
    expect(result.current.draft).toBe('older, from here');
    expect(saveDraft).not.toHaveBeenCalled();
    expect(deleteDraft).not.toHaveBeenCalled();
    expect(localStorage.getItem('draft:ada:ai:c1')).toBe('older, from here');
    expect(localStorage.getItem('draft:ada:unsent:ai:c1')).toBe('1');
  });

  it('leaves a newer draft there alone once it can be read', async () => {
    const first = renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    await answer('ai:c1', undefined);
    first.unmount();
    renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    await answer('ai:c1', 'newer, from another device');
    await afterTheDebounce();
    expect(saveDraft).not.toHaveBeenCalled();
    expect(deleteDraft).not.toHaveBeenCalled();
  });

  it('sends the unsent text once it reads that the account has none', async () => {
    const first = renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    await answer('ai:c1', undefined);
    first.unmount();
    renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    await answer('ai:c1', null);
    await afterTheDebounce();
    expect(saveDraft).toHaveBeenCalledWith('ai:c1', 'older, from here');
  });

  it('does nothing with an answer that lands after another tab signed someone else in', async () => {
    const { result } = renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    localStorage.setItem(LAST_USER_KEY, 'ben');
    await answer('ai:c1', 'from Ben');
    expect(result.current.draft).toBe('older, from here');
    expect(localStorage.getItem('draft:ada:unsent:ai:c1')).toBe('1');
  });
});

describe('useDraft, emptied before the session has named anyone', () => {
  beforeEach(() => {
    forgetSession();
    localStorage.clear();
  });

  it('leaves a newer draft in their account alone, and shows it', async () => {
    const { result } = renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    act(() => result.current.setDraft('no'));
    act(() => result.current.setDraft(''));
    signIn('ada');
    await answer('ai:c1', 'from another device');
    expect(deleteDraft).not.toHaveBeenCalled();
    expect(result.current.draft).toBe('from another device');
  });

  it('deletes the draft it emptied when the account still holds that one', async () => {
    localStorage.setItem('draft:ada:ai:c1', 'sent now');
    const { result } = renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    act(() => result.current.clearDraft());
    signIn('ada');
    await answer('ai:c1', 'sent now');
    expect(deleteDraft).toHaveBeenCalledTimes(1);
    expect(result.current.draft).toBe('');
  });

  it('does the same after they left the chat', async () => {
    localStorage.setItem('draft:ada:ai:c1', 'sent now');
    const { result, unmount } = renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    act(() => result.current.clearDraft());
    unmount();
    signIn('ada');
    await answer('ai:c1', 'sent now');
    expect(deleteDraft).toHaveBeenCalledTimes(1);
  });

  it('keeps what they type while their account is being read', async () => {
    const { result } = renderHook(() => useDraft('ai:c1'), pageOf('ada'));
    act(() => result.current.setDraft('no'));
    act(() => result.current.setDraft(''));
    signIn('ada');
    act(() => result.current.setDraft('yes'));
    await answer('ai:c1', 'from another device');
    expect(result.current.draft).toBe('yes');
    expect(deleteDraft).not.toHaveBeenCalled();
  });
});
