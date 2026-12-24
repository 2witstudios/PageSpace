import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { ContextRef } from '@/lib/ai/shared/buildContextRef';
import { useSideQuestion as useClassic } from '../useSideQuestion';
import { useSideQuestion as useImago } from '@/imago/retained/components/ai/btw/useSideQuestion';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: fetchMock }));

// The registration only mirrors streaming state into the editing store —
// irrelevant to the conversation-switch teardown under test here.
vi.mock('@/lib/ai/shared', () => ({ useStreamingRegistration: vi.fn() }));
vi.mock('@/imago/retained/lib/ai/shared', () => ({ useStreamingRegistration: vi.fn() }));

const streamResponse = (chunks: string[]) => {
  let i = 0;
  return {
    ok: true,
    body: {
      getReader: () => ({
        read: async () =>
          i < chunks.length
            ? { done: false, value: new TextEncoder().encode(chunks[i++]) }
            : { done: true, value: undefined },
      }),
    },
  };
};

/**
 * All three wired surfaces (SessionChat, GlobalAssistantView, SidebarChatTab)
 * share this hook, so the conversation-switch teardown must live here: a card
 * from the previous conversation — completed or aborted mid-"Thinking…" —
 * must never survive into the next conversation.
 */
describe.each([['classic', useClassic], ['Imago', useImago]])('useSideQuestion in %s — conversation switch teardown', (_name, useSideQuestion) => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('names the place it is asked from, and only then: moving elsewhere while it is answered changes nothing', async () => {
    let answered: (value: unknown) => void = () => {};
    fetchMock.mockImplementation(() => new Promise((resolve) => { answered = resolve; }));
    const place = { routeType: 'drive', driveId: 'd1' } as const;
    // As the composer does: it asks from wherever it is when the question is sent.
    const { result, rerender } = renderHook(({ at }: { at: ContextRef }) => {
      const { ask, state } = useSideQuestion('conv-1');
      return { state, send: () => ask('Why?', at) };
    }, { initialProps: { at: place as ContextRef } });
    act(() => { void result.current.send(); });
    rerender({ at: { routeType: 'drive', driveId: 'd2' } });
    await act(async () => answered(streamResponse(['Because.'])));
    await waitFor(() => expect(result.current.state?.text).toBe('Because.'));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ conversationId: 'conv-1', question: 'Why?', contextRef: place });
  });

  it('clears a completed card when the conversation changes', async () => {
    fetchMock.mockResolvedValue(streamResponse(['partial answer']));
    const { result, rerender } = renderHook(
      ({ conversationId }) => useSideQuestion(conversationId),
      { initialProps: { conversationId: 'conv-1' } }
    );
    await act(async () => {
      await result.current.ask('Why?');
    });
    await waitFor(() => expect(result.current.state?.loading).toBe(false));
    expect(result.current.state?.text).toBe('partial answer');

    rerender({ conversationId: 'conv-2' });
    expect(result.current.state).toBeNull();
  });

  it('clears an in-flight card and aborts the stream when the conversation changes', async () => {
    let capturedSignal: AbortSignal | null | undefined;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal;
      return new Promise(() => {}); // never resolves: the stream stays in flight
    });
    const { result, rerender } = renderHook(
      ({ conversationId }) => useSideQuestion(conversationId),
      { initialProps: { conversationId: 'conv-1' } }
    );
    act(() => {
      void result.current.ask('Why?');
    });
    await waitFor(() => expect(result.current.state?.loading).toBe(true));

    rerender({ conversationId: 'conv-2' });
    expect(result.current.state).toBeNull();
    // Abort propagates through the request signal to cancel the server stream.
    expect(capturedSignal?.aborted).toBe(true);
  });
});
