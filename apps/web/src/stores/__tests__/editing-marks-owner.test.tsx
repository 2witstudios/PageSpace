import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import React, { useState } from 'react';
import useSWR from 'swr';

const { fetchWithAuth, uploadAttachment } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  uploadAttachment: vi.fn(),
}));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth }));
vi.mock('@/lib/upload/attachment-client', () => ({ uploadAttachment }));

import { useAttachmentUpload } from '@/hooks/useAttachmentUpload';
import { usePageContent } from '@/hooks/usePageContent';
import { useEditingSession } from '../useEditingSession';
import { useEditingStore } from '../useEditingStore';

const HOUR = 60 * 60 * 1000;
const holdsRefreshes = () => useEditingStore.getState().isAnyEditing();
const never = () => new Promise<never>(() => {});
const file = () => new File(['x'], 'x.png', { type: 'image/png' });

beforeEach(() => {
  vi.useFakeTimers();
  useEditingStore.getState().clearAllSessions();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

let stored = 'stored';
function Editor({ crash = false }: { crash?: boolean }) {
  const [typed, setTyped] = useState<string | null>(null);
  useEditingSession('editor', typed !== null, 'document');
  const { data } = useSWR('page', async () => stored, {
    refreshInterval: 1000,
    isPaused: holdsRefreshes,
    onSuccess: () => setTyped(null),
  });
  if (crash) throw new Error('crashed');
  return <input aria-label="text" value={typed ?? data ?? ''} onChange={(e) => setTyped(e.target.value)} />;
}
class Boundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError = () => ({ failed: true });
  render() {
    return this.state.failed ? null : this.props.children;
  }
}
const type = (text: string) => fireEvent.change(screen.getByLabelText('text'), { target: { value: text } });

describe('a mark whose editor is gone', () => {
  it('stops counting when the editor closes', () => {
    const { unmount } = render(<Editor />);
    type('half');
    expect(holdsRefreshes()).toBe(true);
    unmount();
    expect(holdsRefreshes()).toBe(false);
  });

  it('stops counting when the editor crashes', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rerender } = render(<Boundary><Editor /></Boundary>);
    type('half');
    expect(holdsRefreshes()).toBe(true);
    rerender(<Boundary><Editor crash /></Boundary>);
    expect(holdsRefreshes()).toBe(false);
  });

  it('stops counting when a composer closes during an upload that never settles', async () => {
    uploadAttachment.mockImplementation(never);
    const { result, unmount } = renderHook(() => useAttachmentUpload({ uploadUrl: '/upload' }));
    act(() => void result.current.uploadFile(file()));
    expect(holdsRefreshes()).toBe(true);
    unmount();
    expect(holdsRefreshes()).toBe(false);
  });

  it('stops counting while the composer stays open, once an upload has stalled, and counts for the next file', async () => {
    let finishFirst = (_: unknown) => {};
    uploadAttachment.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; })).mockImplementation(never);
    const { result, unmount } = renderHook(() => useAttachmentUpload({ uploadUrl: '/upload' }));
    act(() => void result.current.uploadFiles([file(), file()]));
    act(() => void vi.advanceTimersByTime(4 * 60_000));
    await act(async () => finishFirst({ ok: false, errorMessage: 'too big' }));
    act(() => void vi.advanceTimersByTime(4 * 60_000));
    expect(holdsRefreshes()).toBe(true);
    act(() => void vi.advanceTimersByTime(60_000));
    expect(holdsRefreshes()).toBe(false);
    expect(result.current.isUploading).toBe(true);
    unmount();
  });

  it.each(['while the save is out', 'before the save goes out'])('lets go a minute after the editor closed %s, if it never settles', async (when) => {
    fetchWithAuth.mockImplementation(never);
    const { result, unmount } = renderHook(() => usePageContent({ pageId: 'p', initialContent: '' }));
    act(() => result.current.save('<p>typed</p>'));
    if (when === 'while the save is out') act(() => void vi.advanceTimersByTime(1000));
    unmount();
    expect(fetchWithAuth).toHaveBeenCalledWith('/api/pages/p', expect.objectContaining({ body: JSON.stringify({ content: '<p>typed</p>' }) }));
    expect(holdsRefreshes()).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(holdsRefreshes()).toBe(false);
  });
});

describe('a mark whose editor is open but paused', () => {
  it('keeps the unsaved text from being refreshed away, however long the pause', async () => {
    stored = 'stored';
    render(<Editor />);
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(screen.getByLabelText('text')).toHaveValue('stored');
    type('not saved yet');
    stored = 'from the server';
    await act(() => vi.advanceTimersByTimeAsync(HOUR));
    expect(holdsRefreshes()).toBe(true);
    expect(screen.getByLabelText('text')).toHaveValue('not saved yet');
  });

  it('keeps the text of a save that never settles, and sends newer text', () => {
    fetchWithAuth.mockReset().mockImplementation(never);
    const { result, unmount } = renderHook(() => usePageContent({ pageId: 'p', initialContent: '' }));
    act(() => result.current.save('first'));
    act(() => void vi.advanceTimersByTime(HOUR));
    expect(result.current.content).toBe('first');
    act(() => result.current.save('second'));
    act(() => void vi.advanceTimersByTime(1000));
    expect(result.current.content).toBe('second');
    expect(fetchWithAuth).toHaveBeenLastCalledWith('/api/pages/p', expect.objectContaining({ body: JSON.stringify({ content: 'second' }) }));
    unmount();
  });
});
