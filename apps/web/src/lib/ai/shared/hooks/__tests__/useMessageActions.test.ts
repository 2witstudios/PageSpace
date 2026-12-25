import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { UIMessage } from 'ai';
import { toast } from 'sonner';
import { ApiRequestError, del, patch } from '@/lib/auth/auth-fetch';
import { useMessageActions } from '../useMessageActions';

// Partial, keeping the real module's exports. `del` stays a spy because the retry suite asserts
// that a Retry issues NO client-side DELETE (CHAT-3); edit/delete still use `patch` / `del`.
vi.mock('@/lib/auth/auth-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/auth-fetch')>()),
  fetchWithAuth: vi.fn(),
  patch: vi.fn(),
  del: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/ai/core/browser-session-id', () => ({
  getBrowserSessionId: vi.fn().mockReturnValue('session-1'),
}));

/**
 * CHAT-3 — RETRY IS A REGENERATE TURN, AND THE SERVER DOES THE DELETING.
 *
 * Retry used to DELETE each superseded assistant row from the client, await them all, and then
 * POST a body of only `{ chatId, conversationId }` — so a failed DELETE blocked the retry, and the
 * regenerated reply silently ran on the user's default model with the composer's toggles dropped.
 * Now it names the user message to re-answer and carries the same body a normal send carries.
 */
describe('useMessageActions — handleRetry (server-side regenerate)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const sendBody = () => ({
    chatId: 'stale-agent',
    conversationId: 'stale-conv',
    selectedProvider: 'openrouter',
    selectedModel: 'model-x',
    isReadOnly: true,
    webSearchEnabled: true,
    contextRef: { kind: 'page', pageId: 'p1' },
    mcpTools: [{ name: 'tool' }],
  });

  it('given a retry, should regenerate the named user message with the send\'s own settings', async () => {
    const regenerate = vi.fn();
    const { result } = renderHook(() =>
      useMessageActions({
        agentId: 'agent-1',
        conversationId: 'agent-conv-1',
        messages: [],
        regenerate,
        buildBody: sendBody,
      }),
    );

    act(() => {
      result.current.handleRetry('u1');
    });

    expect(regenerate).toHaveBeenCalledWith({
      userMessageId: 'u1',
      body: {
        ...sendBody(),
        // The conversation this retry is FOR wins over whatever the body builder captured.
        chatId: 'agent-1',
        conversationId: 'agent-conv-1',
      },
    });
  });

  it('given global mode, should name only the conversation (no chatId)', async () => {
    const regenerate = vi.fn();
    const { result } = renderHook(() =>
      useMessageActions({
        agentId: null,
        conversationId: 'global-conv-1',
        messages: [],
        regenerate,
        buildBody: () => ({ selectedModel: 'm' }),
      }),
    );

    act(() => {
      result.current.handleRetry('u1');
    });

    expect(regenerate).toHaveBeenCalledWith({
      userMessageId: 'u1',
      body: { selectedModel: 'm', conversationId: 'global-conv-1' },
    });
  });

  it('given the conversation changes between renders, should regenerate in the NEW conversation', async () => {
    const regenerate = vi.fn();
    const { result, rerender } = renderHook(
      ({ conversationId }) =>
        useMessageActions({ agentId: null, conversationId, messages: [], regenerate, buildBody: () => ({}) }),
      { initialProps: { conversationId: 'conv-first' } },
    );

    rerender({ conversationId: 'conv-second' });
    act(() => {
      result.current.handleRetry('u1');
    });

    expect(regenerate).toHaveBeenCalledWith({ userMessageId: 'u1', body: { conversationId: 'conv-second' } });
  });

  it('given superseded replies after the user message, should DELETE nothing from the client', async () => {
    const regenerate = vi.fn();
    const { result } = renderHook(() =>
      useMessageActions({
        agentId: 'agent-1',
        conversationId: 'conv-1',
        messages: [
          { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
          { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'reply' }] },
          { id: 'a2', role: 'assistant', parts: [{ type: 'text', text: 'more' }] },
        ] as UIMessage[],
        regenerate,
        buildBody: () => ({}),
      }),
    );

    act(() => {
      result.current.handleRetry('u1');
    });

    expect(del).not.toHaveBeenCalled();
    expect(regenerate).toHaveBeenCalledTimes(1);
  });

  it('given no conversation, should not regenerate', async () => {
    const regenerate = vi.fn();
    const { result } = renderHook(() =>
      useMessageActions({ agentId: null, conversationId: null, messages: [], regenerate, buildBody: () => ({}) }),
    );

    act(() => {
      result.current.handleRetry('u1');
    });

    expect(regenerate).not.toHaveBeenCalled();
  });
});

describe('useMessageActions — on an outdated page', () => {
  it.each([
    ['edit', 410, 'PageSpace has been updated. Reload to continue.'],
    ['edit', 500, 'Failed to save edit. Your local changes may not persist.'],
    ['delete', 410, 'PageSpace has been updated. Reload to continue.'],
    ['delete', 500, 'Failed to delete message'],
  ] as const)('given a message %s answered %i, should say "%s"', async (action, status, message) => {
    vi.clearAllMocks();
    vi.mocked(patch).mockRejectedValue(new ApiRequestError('gone', status));
    vi.mocked(del).mockRejectedValue(new ApiRequestError('gone', status));
    const { result } = renderHook(() =>
      useMessageActions({ agentId: null, conversationId: 'conv-1', messages: [{ id: 'm1', role: 'user', parts: [] }], regenerate: vi.fn(), buildBody: () => ({}) }),
    );

    await act(async () => {
      await (action === 'edit' ? result.current.handleEdit('m1', 'new') : result.current.handleDelete('m1')).catch(() => undefined);
    });
    expect(toast.error).toHaveBeenCalledWith(message);
    vi.mocked(del).mockResolvedValue(undefined);
  });
});
