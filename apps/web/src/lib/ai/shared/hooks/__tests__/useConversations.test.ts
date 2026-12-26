// @vitest-environment jsdom
import '@/test/imago-setup';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createElement } from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { useConversations } from '@/lib/ai/shared/hooks/useConversations';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/ai/core/browser-session-id', () => ({ getBrowserSessionId: () => 'sess-1' }));

import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { forgetPageOutdated, PAGE_OUTDATED_MESSAGE } from '@/lib/ai/shared/page-outdated';

const mockFetchWithAuth = fetchWithAuth as unknown as ReturnType<typeof vi.fn>;

describe('useConversations createConversation', () => {
  beforeEach(() => {
    mockFetchWithAuth.mockReset();
  });

  it('given createConversation is called, should invoke onConversationCreate synchronously with a client-generated id before the create request resolves', async () => {
    let resolveFetch!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveFetch = resolve;
    });
    mockFetchWithAuth.mockReturnValue(pending);

    const onConversationCreate = vi.fn();
    const { result } = renderHook(() =>
      useConversations({
        agentId: 'agent-1',
        currentConversationId: null,
        enabled: false,
        onConversationCreate,
      })
    );

    let createPromise!: Promise<string | null>;
    act(() => {
      createPromise = result.current.createConversation();
    });

    // Must fire before the network request resolves — this is the whole point.
    expect(onConversationCreate).toHaveBeenCalledTimes(1);
    const generatedId = onConversationCreate.mock.calls[0][0] as string;
    expect(typeof generatedId).toBe('string');
    expect(generatedId.length).toBeGreaterThan(0);

    resolveFetch({ ok: true, json: async () => ({ conversationId: generatedId }) });
    const resolvedId = await act(() => createPromise);
    expect(resolvedId).toBe(generatedId);
  });

  it('given createConversation is called twice back to back, should generate distinct ids without waiting on the network', () => {
    mockFetchWithAuth.mockReturnValue(new Promise(() => {}));
    const onConversationCreate = vi.fn();
    const { result } = renderHook(() =>
      useConversations({
        agentId: 'agent-1',
        currentConversationId: null,
        enabled: false,
        onConversationCreate,
      })
    );

    act(() => {
      void result.current.createConversation();
      void result.current.createConversation();
    });

    expect(onConversationCreate).toHaveBeenCalledTimes(2);
    const firstId = onConversationCreate.mock.calls[0][0];
    const secondId = onConversationCreate.mock.calls[1][0];
    expect(firstId).not.toBe(secondId);
  });

  it('given the create request ultimately fails, should not retract the already-issued id (no rollback of identity)', async () => {
    mockFetchWithAuth.mockResolvedValue({ ok: false });
    const onConversationCreate = vi.fn();
    const { result } = renderHook(() =>
      useConversations({
        agentId: 'agent-1',
        currentConversationId: null,
        enabled: false,
        onConversationCreate,
      })
    );

    let createPromise!: Promise<string | null>;
    act(() => {
      createPromise = result.current.createConversation();
    });
    const issuedId = onConversationCreate.mock.calls[0][0];

    const resolvedId = await act(() => createPromise);
    expect(resolvedId).toBe(issuedId);
    expect(onConversationCreate).toHaveBeenCalledTimes(1);
  });

  it('given no agent yet, should create nothing and send nothing', async () => {
    const onConversationCreate = vi.fn();
    const { result } = renderHook(() =>
      useConversations({ agentId: null, currentConversationId: null, enabled: false, onConversationCreate })
    );

    expect(await act(() => result.current.createConversation())).toBeNull();
    expect(onConversationCreate).not.toHaveBeenCalled();
    expect(mockFetchWithAuth).not.toHaveBeenCalled();
  });
});

// A caller reacting to the deletion (resetting UI bound to this
// conversationId) needs to tell success from failure — the previous version
// resolved regardless of outcome, with no signal either way (review finding
// — chatgpt-codex-connector and coderabbitai on PR #2299).
describe('useConversations deleteConversation', () => {
  beforeEach(() => {
    mockFetchWithAuth.mockReset();
  });

  it('given the DELETE succeeds, resolves true and notifies the parent', async () => {
    mockFetchWithAuth.mockResolvedValue({ ok: true });
    const onConversationDelete = vi.fn();
    const { result } = renderHook(() =>
      useConversations({
        agentId: 'agent-1',
        currentConversationId: 'conv-1',
        enabled: false,
        onConversationDelete,
      })
    );

    const succeeded = await act(() => result.current.deleteConversation('conv-1'));

    expect(succeeded).toBe(true);
    expect(onConversationDelete).toHaveBeenCalledWith('conv-1');
  });

  it('given the DELETE is refused (e.g. a 409), resolves false, surfaces the server-provided reason, and does NOT notify the parent', async () => {
    mockFetchWithAuth.mockResolvedValue({
      ok: false,
      json: async () => ({ error: 'This is the only open conversation in its session.' }),
    });
    const onConversationDelete = vi.fn();
    const { result } = renderHook(() =>
      useConversations({
        agentId: 'agent-1',
        currentConversationId: 'conv-1',
        enabled: false,
        onConversationDelete,
      })
    );

    const { toast } = await import('sonner');
    const succeeded = await act(() => result.current.deleteConversation('conv-1'));

    expect(succeeded).toBe(false);
    expect(onConversationDelete).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('This is the only open conversation in its session.');
  });

  it('given the DELETE request throws (network failure), resolves false and does NOT notify the parent', async () => {
    mockFetchWithAuth.mockRejectedValue(new Error('network down'));
    const onConversationDelete = vi.fn();
    const { result } = renderHook(() =>
      useConversations({
        agentId: 'agent-1',
        currentConversationId: 'conv-1',
        enabled: false,
        onConversationDelete,
      })
    );

    const succeeded = await act(() => result.current.deleteConversation('conv-1'));

    expect(succeeded).toBe(false);
    expect(onConversationDelete).not.toHaveBeenCalled();
  });
});

describe('useConversations conversation list', () => {
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    createElement(SWRConfig, { value: { provider: () => new Map() } }, children);

  beforeEach(() => {
    mockFetchWithAuth.mockReset();
  });

  it('given no agent yet, fetches nothing', () => {
    const { result } = renderHook(
      () => useConversations({ agentId: null, currentConversationId: null, enabled: true }),
      { wrapper },
    );

    expect(result.current.conversations).toEqual([]);
    expect(mockFetchWithAuth).not.toHaveBeenCalled();
  });

  it('given the address is gone for this page, asks for a reload instead of showing an empty list', async () => {
    mockFetchWithAuth.mockResolvedValue(new Response('', { status: 410 }));

    const { result } = renderHook(
      () => useConversations({ agentId: 'agent-1', currentConversationId: null, enabled: true }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.loadError).toBe(PAGE_OUTDATED_MESSAGE));
    act(forgetPageOutdated);
  });

  it('given the list cannot be loaded, says so', async () => {
    mockFetchWithAuth.mockResolvedValue(new Response('', { status: 500 }));

    const { result } = renderHook(
      () => useConversations({ agentId: 'agent-1', currentConversationId: null, enabled: true }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.loadError).toBe("Your conversations couldn't be loaded."));
  });
});
