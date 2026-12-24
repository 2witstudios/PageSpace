import { describe, it, vi, beforeEach, afterEach, expect } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { assert } from '@/test/riteway';
import { isRichContentEmpty, isDirty, usePageContent } from '../usePageContent';

vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() } }));
vi.mock('@/stores/useEditingStore', () => ({
  useEditingStore: {
    getState: vi.fn(() => ({
      startEditing: vi.fn(),
      endEditing: vi.fn(),
    })),
  },
}));

import { toast } from 'sonner';
import { LAST_USER_KEY } from '@/lib/auth/clear-user-stores';
import { SOMEONE_ELSE_SIGNED_IN } from '@/lib/documents/conflict-resolution';
import { dropKeptText } from '@/lib/documents/kept-text';
import { useAuthStore } from '@/stores/useAuthStore';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
const mockFetch = fetchWithAuth as ReturnType<typeof vi.fn>;

// ─── pure functions ───────────────────────────────────────────────────────────

describe('isRichContentEmpty', () => {
  it('null content', () => {
    assert({
      given: 'null content',
      should: 'be considered empty',
      actual: isRichContentEmpty(null),
      expected: true,
    });
  });

  it('empty string', () => {
    assert({
      given: 'an empty string',
      should: 'be considered empty',
      actual: isRichContentEmpty(''),
      expected: true,
    });
  });

  it('empty paragraph tag', () => {
    assert({
      given: 'an empty paragraph tag',
      should: 'be considered empty',
      actual: isRichContentEmpty('<p></p>'),
      expected: true,
    });
  });

  it('paragraph with only a line break', () => {
    assert({
      given: 'a paragraph containing only a br element',
      should: 'be considered empty',
      actual: isRichContentEmpty('<p><br></p>'),
      expected: true,
    });
  });

  it('paragraph with text', () => {
    assert({
      given: 'a paragraph with text content',
      should: 'not be considered empty',
      actual: isRichContentEmpty('<p>hello</p>'),
      expected: false,
    });
  });

  it('whitespace only', () => {
    assert({
      given: 'only whitespace after stripping tags',
      should: 'be considered empty',
      actual: isRichContentEmpty('<p>   </p>'),
      expected: true,
    });
  });
});

// ─── isDirty ─────────────────────────────────────────────────────────────────

describe('isDirty', () => {
  it('null is not dirty', () => {
    assert({
      given: 'null pending content',
      should: 'not be dirty',
      actual: isDirty(null),
      expected: false,
    });
  });

  it('empty string is dirty', () => {
    assert({
      given: 'an empty string queued as a write',
      should: 'be dirty since a write is pending',
      actual: isDirty(''),
      expected: true,
    });
  });

  it('non-empty string is dirty', () => {
    assert({
      given: 'a non-empty string queued as a write',
      should: 'be dirty',
      actual: isDirty('<p>content</p>'),
      expected: true,
    });
  });
});

// ─── hook ─────────────────────────────────────────────────────────────────────

describe('usePageContent', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.clearAllMocks());

  it('null pageId skips fetch', () => {
    const { result } = renderHook(() => usePageContent({ pageId: null }));

    assert({
      given: 'a null pageId',
      should: 'return null content without fetching',
      actual: result.current.content,
      expected: null,
    });

    assert({
      given: 'a null pageId',
      should: 'not call the network',
      actual: mockFetch.mock.calls.length,
      expected: 0,
    });
  });

  it('disabled skips fetch', () => {
    const { result } = renderHook(() =>
      usePageContent({ pageId: 'page-1', enabled: false })
    );

    assert({
      given: 'enabled is false',
      should: 'not fetch and return null content',
      actual: result.current.content,
      expected: null,
    });

    assert({
      given: 'enabled is false',
      should: 'not call the network',
      actual: mockFetch.mock.calls.length,
      expected: 0,
    });
  });

  it('fetches content when enabled with a pageId', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ content: '<p>task description</p>' }),
    });

    const { result } = renderHook(() => usePageContent({ pageId: 'page-1' }));

    await waitFor(() => {
      expect(result.current.content).toEqual('<p>task description</p>');
    });

    assert({
      given: 'a valid pageId and enabled',
      should: 'return the fetched page content',
      actual: result.current.content,
      expected: '<p>task description</p>',
    });
  });

  it('returns null content when fetch fails', async () => {
    mockFetch.mockRejectedValueOnce(new Error('network error'));

    const { result } = renderHook(() => usePageContent({ pageId: 'page-1' }));

    await waitFor(() => {
      expect(result.current.isLoading).toEqual(false);
    });

    assert({
      given: 'a network error during fetch',
      should: 'return null content without throwing',
      actual: result.current.content,
      expected: null,
    });
  });

  it('initialContent seeds state without fetching', () => {
    const { result } = renderHook(() =>
      usePageContent({ pageId: 'page-1', initialContent: '<p>seeded</p>' })
    );

    assert({
      given: 'initialContent is provided',
      should: 'return seeded content immediately',
      actual: result.current.content,
      expected: '<p>seeded</p>',
    });

    assert({
      given: 'initialContent is provided',
      should: 'not call the network',
      actual: mockFetch.mock.calls.length,
      expected: 0,
    });
  });

  it('initialContent null seeds state without fetching', () => {
    const { result } = renderHook(() =>
      usePageContent({ pageId: 'page-1', initialContent: null })
    );

    assert({
      given: 'initialContent is explicitly null',
      should: 'return null content without fetching',
      actual: result.current.content,
      expected: null,
    });

    assert({
      given: 'initialContent is explicitly null',
      should: 'not call the network on first render',
      actual: mockFetch.mock.calls.length,
      expected: 0,
    });
  });
});

// ─── someone else signed in ──────────────────────────────────────────────────

describe('usePageContent, once another tab has signed someone else in', () => {
  const patches = () => mockFetch.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(init.body).content);
  /** What the server holds: a save changes it, and so can someone else. */
  let stored = 'stored';
  const open = () => renderHook(() => usePageContent({ pageId: 'page-1', initialContent: 'stored', debounceMs: 10 }));
  const pause = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

  beforeEach(() => {
    localStorage.clear();
    stored = 'stored';
    vi.mocked(toast.warning).mockClear();
    mockFetch.mockReset().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') stored = JSON.parse(String(init.body)).content;
      return { ok: true, json: async () => ({ content: stored }) };
    });
    act(() => useAuthStore.getState().setUser({ id: 'ada', name: 'Ada', email: null }));
    dropKeptText('page-1');
  });

  it('sends nothing, from a pause or a blur, and keeps the text for when its writer is back', async () => {
    const { result } = open();
    act(() => result.current.save('from Ada'));
    localStorage.setItem(LAST_USER_KEY, 'ben');
    await pause();
    await act(() => result.current.forceSave());
    expect(patches()).toEqual([]);
    expect(result.current.content).toBe('from Ada');
    expect(toast.error).toHaveBeenCalledWith(SOMEONE_ELSE_SIGNED_IN, expect.anything());
    localStorage.setItem(LAST_USER_KEY, 'ada');
    await act(() => result.current.forceSave());
    expect(patches()).toEqual(['from Ada']);
  });

  it('sends nothing when it closes, and shows the text when it opens again', async () => {
    const first = open();
    act(() => first.result.current.save('from Ada'));
    localStorage.setItem(LAST_USER_KEY, 'ben');
    first.unmount();
    expect(patches()).toEqual([]);
    localStorage.setItem(LAST_USER_KEY, 'ada');
    const again = open();
    await waitFor(() => expect(again.result.current.content).toBe('from Ada'));
    expect(again.result.current.isLoading).toBe(false);
    again.unmount();
    expect(patches()).toEqual(['from Ada']);
  });

  const writeAndLeave = () => {
    const editor = open();
    act(() => editor.result.current.save('from Ada'));
    localStorage.setItem(LAST_USER_KEY, 'ben');
    editor.unmount();
    localStorage.setItem(LAST_USER_KEY, 'ada');
  };

  it('saves the text by itself once it is back, if the page still holds what it was written over', async () => {
    writeAndLeave();
    open();
    await waitFor(() => expect(patches()).toEqual(['from Ada']));
  });

  it('never puts it over what was saved there since: the page is shown, and the text offered to copy', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    writeAndLeave();
    stored = 'from Cleo';
    const again = open();
    await waitFor(() => expect(again.result.current.content).toBe('from Cleo'));
    await pause();
    again.unmount();
    expect(patches()).toEqual([]);
    const [, options] = vi.mocked(toast.warning).mock.calls[0];
    (options?.action as unknown as { onClick: () => void }).onClick();
    expect(writeText).toHaveBeenCalledWith('from Ada');
    vi.unstubAllGlobals();
  });

  it('forgets it once newer text is saved there, even if the page comes to hold the older text again', async () => {
    writeAndLeave();
    stored = 'from Cleo';
    const again = open();
    await waitFor(() => expect(again.result.current.content).toBe('from Cleo'));
    act(() => again.result.current.save('newer, from Ada'));
    await waitFor(() => expect(patches()).toEqual(['newer, from Ada']));
    again.unmount();
    stored = 'stored';
    const last = open();
    await pause();
    expect(last.result.current.content).toBe('stored');
    expect(patches()).toEqual(['newer, from Ada']);
  });

  /** A save that is answered only when told to. */
  const heldSave = () => {
    let answer = () => {};
    mockFetch.mockImplementationOnce((_url: string, init: RequestInit) => new Promise((resolve) => {
      answer = () => {
        stored = JSON.parse(String(init.body)).content;
        resolve({ ok: true, json: async () => ({ content: stored }) });
      };
    }));
    return () => act(async () => answer());
  };

  it('keeps newer text when an older save is answered after the editor closed', async () => {
    const answer = heldSave();
    const first = open();
    act(() => first.result.current.save('older'));
    await pause();
    act(() => first.result.current.save('older, and newer'));
    localStorage.setItem(LAST_USER_KEY, 'ben');
    first.unmount();
    localStorage.setItem(LAST_USER_KEY, 'ada');
    await answer();

    const again = open();
    await waitFor(() => expect(again.result.current.content).toBe('older'));
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(patches()).toEqual(['older']);
  });

  it('does not offer text that its own save, answered after the editor closed, did store', async () => {
    const answer = heldSave();
    const first = open();
    act(() => first.result.current.save('from Ada'));
    await pause();
    localStorage.setItem(LAST_USER_KEY, 'ben');
    first.unmount();
    localStorage.setItem(LAST_USER_KEY, 'ada');
    await answer();

    open();
    await pause();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(patches()).toEqual(['from Ada']);
  });

  it('says so when the text cannot be copied, as where the browser has no clipboard', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: undefined });
    writeAndLeave();
    stored = 'from Cleo';
    open();
    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    const [, options] = vi.mocked(toast.warning).mock.calls[0];
    (options?.action as unknown as { onClick: () => void }).onClick();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not copy your text.', expect.anything()));
    vi.unstubAllGlobals();
  });

  it('is kept until the page can be read', async () => {
    writeAndLeave();
    mockFetch.mockResolvedValueOnce({ ok: false, json: async () => ({}) });
    const failed = open();
    await waitFor(() => expect(failed.result.current.isLoading).toBe(false));
    failed.unmount();
    expect(patches()).toEqual([]);
    const again = open();
    await waitFor(() => expect(again.result.current.content).toBe('from Ada'));
  });

  it('counts a sheet that closes but stays mounted as closed', async () => {
    const { result, rerender } = renderHook(({ enabled }) => usePageContent({ pageId: 'page-1', enabled, initialContent: 'stored', debounceMs: 10 }), { initialProps: { enabled: true } });
    act(() => result.current.save('from Ada'));
    localStorage.setItem(LAST_USER_KEY, 'ben');
    rerender({ enabled: false });
    localStorage.setItem(LAST_USER_KEY, 'ada');
    await pause();
    expect(patches()).toEqual([]);
    rerender({ enabled: true });
    await waitFor(() => expect(result.current.content).toBe('from Ada'));
    rerender({ enabled: false });
    expect(patches()).toEqual(['from Ada']);
  });

  it('keeps nothing for the next person', async () => {
    const first = open();
    act(() => first.result.current.save('from Ada'));
    localStorage.setItem(LAST_USER_KEY, 'ben');
    first.unmount();
    act(() => useAuthStore.getState().setUser({ id: 'ben', name: 'Ben', email: null }));
    expect(open().result.current.content).toBe('stored');
  });

  it('neither sends nor shows it to the next person when it closes after they signed in on this page', () => {
    const first = open();
    act(() => first.result.current.save('from Ada'));
    act(() => useAuthStore.getState().setUser({ id: 'ben', name: 'Ben', email: null }));
    first.unmount();
    expect(patches()).toEqual([]);
    expect(open().result.current.content).toBe('stored');
  });

  it('does not send one page’s text to the page opened after it', async () => {
    const { result, rerender } = renderHook(({ pageId }) => usePageContent({ pageId, initialContent: 'stored', debounceMs: 10 }), { initialProps: { pageId: 'page-1' } });
    act(() => result.current.save('for page 1'));
    rerender({ pageId: 'page-2' });
    await act(() => result.current.forceSave());
    expect(mockFetch.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([url]) => url)).toEqual(['/api/pages/page-1']);
  });
});
