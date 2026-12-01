import '@/retained/test/setup';
// @vitest-environment jsdom
// The vendored send shell's own suite — the web suite with imago's paths (CHAT-1 parity). Errors
// thrown in this jsdom realm are matched on `message`: `toThrow(regex)` reads a cross-realm Error as ''.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { UIMessage } from 'ai';

const fetchWithAuth = vi.fn();
const openStreamSession = vi.fn();

vi.mock('@/retained/lib/auth/auth-fetch', () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));

vi.mock('@/retained/lib/ai/core/browser-session-id', () => ({
  getBrowserSessionId: () => 'session-A',
}));

vi.mock('@/retained/lib/ai/streams/streamSessionRegistry', () => ({
  openStreamSession: (descriptor: unknown) => openStreamSession(descriptor),
}));

import {
  ADMISSION_ENVELOPE_CONTENT_TYPE,
  STREAM_MODE_DETACHED,
  STREAM_MODE_HEADER,
  STREAM_MODE_INLINE,
} from '@/retained/lib/ai/core/detached-stream-mode';
import { usePendingStreamsStore } from '@/retained/stores/usePendingStreamsStore';
import { useConversationMessagesStore } from '@/retained/stores/useConversationMessagesStore';
import { conversationMessagesActions } from '@/retained/hooks/conversationMessagesActions';
import { useChatSession } from '../useChatSession';

const envelope = (overrides: Record<string, unknown> = {}) =>
  new Response(
    JSON.stringify({
      mode: STREAM_MODE_DETACHED,
      messageId: 'msg-1',
      conversationId: 'conv-1',
      channelId: 'page-1',
      streamId: 'stream-1',
      startedAt: '2026-08-14T10:00:00.000Z',
      ...overrides,
    }),
    { status: 200, headers: { 'content-type': ADMISSION_ENVELOPE_CONTENT_TYPE } },
  );

/**
 * A legacy body in REAL SSE framing: every `data:` record is terminated by a blank line.
 *
 * The fixture used single `\n` separators, which the parser also happens to accept — so it
 * never exercised the framing the server actually emits (review: coderabbitai on PR #2410).
 */
const sseResponse = (records: string[]) =>
  new Response(records.map((r) => `data: ${r}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });

/** A COMPLETE reply on the body, marked so the client does not mistake it for a stream. */
const inlineResponse = (records: string[]) =>
  new Response(records.map((r) => `data: ${r}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream', [STREAM_MODE_HEADER]: STREAM_MODE_INLINE },
  });

const userMessage = (text: string): UIMessage =>
  ({ id: `u-${text}`, role: 'user', parts: [{ type: 'text', text }] }) as UIMessage;

const mount = (overrides: Partial<Parameters<typeof useChatSession>[0]> = {}) => {
  const base: UIMessage[] = [];
  return renderHook(() =>
    useChatSession({
      api: '/api/ai/chat',
      channelId: 'page-1',
      conversationId: 'conv-1',
      triggeredBy: { userId: 'user-1', displayName: 'Ada' },
      getBaseMessages: () => base,
      ...overrides,
    }),
  );
};

const requestInit = (call = 0) => fetchWithAuth.mock.calls[call][1] as RequestInit;
const requestBody = (call = 0) => JSON.parse(String(requestInit(call).body));

beforeEach(() => {
  vi.clearAllMocks();
  usePendingStreamsStore.setState({ streams: new Map() });
  useConversationMessagesStore.setState({ byConversationId: {} });
  fetchWithAuth.mockResolvedValue(envelope());
});

describe('useChatSession — the send', () => {
  it('asks for a detached stream and identifies the tab', async () => {
    // `X-Browser-Session-Id` moved here from `createStreamTrackingFetch` — it is what the
    // server stamps on broadcasts so the originating TAB can filter its own echoes.
    const { result } = mount();

    await act(async () => {
      await result.current.sendMessage(userMessage('hi'), 'conv-1');
    });

    const headers = requestInit().headers as Record<string, string>;
    expect(headers[STREAM_MODE_HEADER]).toBe(STREAM_MODE_DETACHED);
    expect(headers['X-Browser-Session-Id']).toBe('session-A');
  });

  it('given an admission envelope, opens ONE session from the id the server STATED', async () => {
    const { result } = mount();

    await act(async () => {
      await result.current.sendMessage(userMessage('hi'), 'conv-1');
    });

    expect(openStreamSession).toHaveBeenCalledTimes(1);
    expect(openStreamSession).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'msg-1',
        conversationId: 'conv-1',
        channelId: 'page-1',
        isOwn: true,
        triggeredBy: { userId: 'user-1', displayName: 'Ada' },
      }),
    );
  });

  it('given an INLINE reply (/help), commits it as a finished message and opens NO session', async () => {
    // The `/help` short-circuit answers from code: no lifecycle, no channel, no
    // `chat:stream_start`. Treating it as an old server's streamed body cancelled the answer
    // after the `start` frame and subscribed to a channel that does not exist — a 404 join, a
    // fruitless poll, and an empty bubble over a locked composer until both gave up.
    conversationMessagesActions.seedConversation('conv-1');
    fetchWithAuth.mockResolvedValue(
      inlineResponse([
        '{"type":"start","messageId":"msg-help"}',
        '{"type":"text-start","id":"t1"}',
        '{"type":"text-delta","id":"t1","delta":"the help text"}',
      ]),
    );
    const { result } = mount();

    await act(async () => {
      await result.current.sendMessage(userMessage('/help'), 'conv-1');
    });

    expect(openStreamSession, 'nothing to subscribe to').not.toHaveBeenCalled();
    expect(
      usePendingStreamsStore.getState().streams.size,
      'and no pending-stream entry to wedge the composer',
    ).toBe(0);

    const committed = conversationMessagesActions.getEntry('conv-1').messages;
    expect(committed.map((m) => m.id)).toContain('msg-help');
    expect(JSON.stringify(committed)).toContain('the help text');
  });

  it('given an inline reply that never names its message, FAILS the send', async () => {
    fetchWithAuth.mockResolvedValue(inlineResponse(['{"type":"text-delta","id":"t1","delta":"x"}']));
    const { result } = mount();

    await act(async () => {
      await expect(result.current.sendMessage(userMessage('/help'), 'conv-1')).rejects.toMatchObject({ message: expect.stringMatching(/never named/i) });
    });
  });

  it('given an OLD SERVER, announces the session from the start frame — no gap, no second writer', async () => {
    // What makes this client safe to deploy FIRST, and the shape matters in both directions.
    //
    // Reading the WHOLE body made the tab a second writer racing the socket's own join for one
    // store entry. Reading NONE of it left a gap: the send resolved, `useSendHandoff` cleared
    // its pendingSend against a store with no entry, and the composer flipped back to Send with
    // nothing on screen until a best-effort broadcast arrived. So: read to the `start` frame,
    // announce, release.
    fetchWithAuth.mockResolvedValue(
      sseResponse([
        '{"type":"start","messageId":"msg-legacy"}',
        '{"type":"text-delta","id":"t1","delta":"hello"}',
      ]),
    );
    const { result } = mount();

    await act(async () => {
      await result.current.sendMessage(userMessage('hi'), 'conv-1');
    });

    // Announced by the SEND, from the id the server named — not left to `chat:stream_start`.
    expect(openStreamSession).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'msg-legacy',
        conversationId: 'conv-1',
        channelId: 'page-1',
        isOwn: true,
      }),
    );
    // And exactly once: the socket event that follows is idempotent at the registry.
    expect(openStreamSession).toHaveBeenCalledTimes(1);
  });

  it('given an old server, the send resolves at admission rather than at end-of-stream', async () => {
    // Draining the body meant `dispatch` awaited the whole generation: `status` stayed
    // 'submitted' throughout, and a mid-stream failure rejected the send — which rolls back the
    // user's own message, even though the server had persisted it and was still generating.
    fetchWithAuth.mockResolvedValue(
      sseResponse(['{"type":"start","messageId":"msg-legacy"}']),
    );
    const { result } = mount();

    await act(async () => {
      await result.current.sendMessage(userMessage('hi'), 'conv-1');
    });

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.error).toBeUndefined();
  });

  it('given an old server whose body never names the message, FAILS the send', async () => {
    // A provider auth failure or truncated response. Nothing was admitted, so reporting success
    // would clear the composer and render nothing.
    fetchWithAuth.mockResolvedValue(sseResponse(['{"type":"error","errorText":"boom"}']));
    const { result } = mount();

    await act(async () => {
      await expect(result.current.sendMessage(userMessage('hi'), 'conv-1')).rejects.toMatchObject({ message: expect.stringMatching(/never named/i) });
    });

    expect(openStreamSession).not.toHaveBeenCalled();
    await waitFor(() => expect(result.current.status).toBe('error'));
  });

  it('given an old server but NO channel to file the stream under, fails loudly', async () => {
    // The store partitions by channel; a stream filed nowhere is invisible.
    fetchWithAuth.mockResolvedValue(sseResponse(['{"type":"start","messageId":"msg-legacy"}']));
    const { result } = mount({ channelId: null });

    await act(async () => {
      await expect(result.current.sendMessage(userMessage('hi'), 'conv-1')).rejects.toMatchObject({ message: expect.stringMatching(/channel/i) });
    });

    expect(openStreamSession).not.toHaveBeenCalled();
  });

  it('given a non-ok response, throws a typed cause and reports an error status', async () => {
    // Moved from `createStreamTrackingFetch`: read the body ONCE, where the status and the real
    // JSON are both in hand, rather than letting a bare Error be built from a re-read.
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'out of credits' }), {
        status: 402,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const onError = vi.fn();
    const { result } = mount({ onError });

    await act(async () => {
      await expect(result.current.sendMessage(userMessage('hi'), 'conv-1')).rejects.toThrow();
    });

    expect(onError).toHaveBeenCalled();
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.error).toBeInstanceOf(Error);
  });

  it('given a MALFORMED admission envelope, fails the send instead of reporting success', async () => {
    // The body is already spent by `response.json()`, so there is no legacy stream to fall back
    // to. Before this, the send fell off the end of an if/else into `setSendState(null)` — a
    // clean-looking send that started no generation and rendered nothing (review: coderabbitai
    // on PR #2410).
    fetchWithAuth.mockResolvedValue(
      new Response('not json', {
        status: 200,
        headers: { 'content-type': ADMISSION_ENVELOPE_CONTENT_TYPE },
      }),
    );
    const onError = vi.fn();
    const { result } = mount({ onError });

    await act(async () => {
      await expect(result.current.sendMessage(userMessage('hi'), 'conv-1')).rejects.toMatchObject({ message: expect.stringMatching(/admission/i) });
    });

    expect(openStreamSession).not.toHaveBeenCalled();
    await waitFor(() => expect(result.current.status).toBe('error'));
  });

  it('sends the new message as a user_message turn, never the history before it', async () => {
    const base = [userMessage('earlier')];
    const { result } = mount({ getBaseMessages: () => base });

    await act(async () => {
      await result.current.sendMessage(userMessage('now'), 'conv-1', { body: { chatId: 'page-1' } });
    });

    expect(requestBody()).toEqual({
      chatId: 'page-1',
      turn: { kind: 'user_message', message: userMessage('now') },
      // Deploy window: an old server pod reads the LAST element of `messages`. One element.
      messages: [userMessage('now')],
    });
  });
});

describe('useChatSession — two conversations at once', () => {
  it('leaves the first send running and does not stop, wait, or refuse the second', async () => {
    // THE acceptance sentence. Under the shared `Chat` this required
    // `useConversationSendHandoff`: a `stop()` on the first read, a wait of up to 1.5s for the
    // status to settle, and a refusal ("The previous response is still wrapping up") if it did
    // not. None of that exists now, so this test's real subject is what is ABSENT.
    let resolveFirst: ((r: Response) => void) | undefined;
    fetchWithAuth
      .mockImplementationOnce(() => new Promise<Response>((res) => { resolveFirst = res; }))
      .mockImplementationOnce(() => Promise.resolve(envelope({ messageId: 'msg-B', conversationId: 'conv-B' })));

    const { result, rerender } = renderHook(
      ({ conversationId }: { conversationId: string }) =>
        useChatSession({
          api: '/api/ai/chat',
          channelId: 'page-1',
          conversationId,
          triggeredBy: { userId: 'user-1', displayName: 'Ada' },
          getBaseMessages: () => [],
        }),
      { initialProps: { conversationId: 'conv-A' } },
    );

    // Send in A — still in flight.
    let firstSend: Promise<void>;
    act(() => {
      firstSend = result.current.sendMessage(userMessage('a'), 'conv-A');
      void firstSend;
    });
    await waitFor(() => expect(result.current.status).toBe('submitted'));

    // Switch to B and send. No handoff, no settle wait, no refusal.
    rerender({ conversationId: 'conv-B' });
    await act(async () => {
      await result.current.sendMessage(userMessage('b'), 'conv-B');
    });

    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    // B admitted and rendering...
    expect(openStreamSession).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'msg-B', conversationId: 'conv-B' }),
    );
    // ...while A is STILL GENERATING, untouched. Asserted on what A's request actually
    // carried, not merely that it had a body.
    expect(requestBody(0).turn).toEqual({ kind: 'user_message', message: userMessage('a') });
    expect(requestBody(1).turn).toEqual({ kind: 'user_message', message: userMessage('b') });

    // Switching back shows A's send state, not B's — each conversation's status is its own.
    rerender({ conversationId: 'conv-A' });
    expect(result.current.status).toBe('submitted');

    // And A completes normally when the server answers.
    await act(async () => {
      resolveFirst!(envelope({ messageId: 'msg-A', conversationId: 'conv-A' }));
      await firstSend!;
    });
    expect(openStreamSession).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'msg-A', conversationId: 'conv-A' }),
    );
  });

  it('reports status per conversation, so a send elsewhere never shows as this one\'s', async () => {
    fetchWithAuth.mockImplementation(() => new Promise<Response>(() => {}));
    const { result } = mount({ conversationId: 'conv-1' });

    act(() => {
      void result.current.sendMessage(userMessage('x'), 'conv-OTHER');
    });

    // A send into a conversation the user is not looking at keeps running and keeps writing to
    // the store; it simply stops being this surface's status.
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    expect(result.current.status).toBe('ready');
  });
});

describe('useChatSession — ask_user after a reload', () => {
  const askUserMessage = (state: string): UIMessage =>
    ({
      id: 'msg-persisted',
      role: 'assistant',
      parts: [{ type: 'tool-ask_user', toolCallId: 'call-1', state }],
    }) as unknown as UIMessage;

  it('answers from the PERSISTED assistant message, with no hydration step', async () => {
    // After a reload useChat's internal array was EMPTY, so `hydrateTransportBeforeReinvoke`
    // had to copy the store's snapshot into it before every re-invocation or the SDK threw on
    // an undefined last message and the route 400'd on `messages are required`. Here the store
    // IS the base, so the persisted message carrying the question is what gets sent.
    const base = [askUserMessage('input-available')];
    const { result } = mount({ getBaseMessages: () => base });

    await act(async () => {
      await result.current.addToolResult({
        tool: 'ask_user',
        toolCallId: 'call-1',
        output: { answers: ['yes'] },
        conversationId: 'conv-1',
      });
    });

    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    expect(requestBody().turn).toEqual({
      kind: 'tool_answer',
      assistantMessageId: 'msg-persisted',
      results: [{ toolCallId: 'call-1', output: { answers: ['yes'] } }],
    });
    // Deploy window: the old server extracts the answers from the trailing assistant message.
    const [compat] = requestBody().messages as UIMessage[];
    const part = compat.parts[0] as unknown as { state: string; output: unknown };
    expect(compat.id).toBe('msg-persisted');
    expect(part.state).toBe('output-available');
    expect(part.output).toEqual({ answers: ['yes'] });
  });

  it('sends the answered message to the old-server compat array stripped to its pausing parts', async () => {
    // One autonomous turn is ONE assistant row and can carry megabytes of tool output; the compat
    // copy is read only for its answered ask_user parts, so nothing else rides along.
    const base = [
      {
        id: 'msg-persisted',
        role: 'assistant',
        parts: [
          { type: 'text', text: 'x'.repeat(100_000) },
          { type: 'tool-read_page', toolCallId: 'r1', state: 'output-available', output: 'y'.repeat(100_000) },
          { type: 'tool-ask_user', toolCallId: 'call-1', state: 'input-available' },
        ],
      } as unknown as UIMessage,
    ];
    const { result } = mount({ getBaseMessages: () => base });

    await act(async () => {
      await result.current.addToolResult({ tool: 'ask_user', toolCallId: 'call-1', output: { answers: ['B'] }, conversationId: 'conv-1' });
    });

    const [compat] = requestBody().messages as UIMessage[];
    expect(compat.parts.map((p) => p.type)).toEqual(['tool-ask_user']);
    expect(String(requestInit().body).length).toBeLessThan(2_000);
  });

  it('does NOT resume while a question on the turn is still unanswered', async () => {
    // The predicate is ask_user-specific on purpose: every PageSpace turn ends with the executed
    // `finish` tool, so the SDK's stock `lastAssistantMessageIsCompleteWithToolCalls` would
    // auto-resubmit after every normal turn and loop forever.
    const base = [
      {
        id: 'msg-persisted',
        role: 'assistant',
        parts: [
          { type: 'tool-ask_user', toolCallId: 'call-1', state: 'input-available' },
          { type: 'tool-ask_user', toolCallId: 'call-2', state: 'input-available' },
        ],
      } as unknown as UIMessage,
    ];
    const { result } = mount({ getBaseMessages: () => base });

    await act(async () => {
      await result.current.addToolResult({
        tool: 'ask_user',
        toolCallId: 'call-1',
        output: { answers: ['yes'] },
        conversationId: 'conv-1',
      });
    });

    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
});

describe('useChatSession — regenerate', () => {
  it('names the user message to re-answer as a regenerate turn, with the send\'s own settings', async () => {
    const base = [userMessage('earlier'), userMessage('the question')];
    const { result } = mount({ getBaseMessages: () => base });

    await act(async () => {
      await result.current.regenerate('conv-1', {
        userMessageId: 'u-the question',
        body: { chatId: 'page-1', selectedModel: 'm-1', webSearchEnabled: true },
      });
    });

    expect(requestBody()).toEqual({
      chatId: 'page-1',
      selectedModel: 'm-1',
      webSearchEnabled: true,
      turn: { kind: 'regenerate', userMessageId: 'u-the question' },
      // NO deploy-window copy, deliberately: an old server would read it as a NEW message and
      // regenerate with its previous reply still in context (it never superseded anything), then
      // leave both replies on screen. With nothing to read it answers 400 and the user can retry —
      // failing closed instead of silently producing the wrong answer.
      messages: [],
    });
  });

  it('given no named message, regenerates the conversation\'s last user message', async () => {
    const base = [userMessage('first'), { id: 'a1', role: 'assistant', parts: [] } as UIMessage];
    const { result } = mount({ getBaseMessages: () => base });

    await act(async () => {
      await result.current.regenerate('conv-1');
    });

    expect(requestBody().turn).toEqual({ kind: 'regenerate', userMessageId: 'u-first' });
  });

  it('given a conversation with no user message, refuses without sending', async () => {
    const { result } = mount({ getBaseMessages: () => [] });

    await act(async () => {
      await expect(result.current.regenerate('conv-1')).rejects.toMatchObject({ message: expect.stringMatching(/nothing to regenerate/i) });
    });
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
});

// CHAT-1 — THE OUTAGE, AS A PROPERTY. A request used to carry every settled message in the
// store, so a long tool-heavy conversation crossed the 10MB middleware cut and died for good.
// Whatever the history, the body is now the same size.
describe('useChatSession — the request does not grow with the conversation (CHAT-1)', () => {
  const big = 'z'.repeat(20_000);
  const historyOf = (n: number): UIMessage[] =>
    Array.from({ length: n }, (_, i) =>
      ({
        id: `h${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        parts: [
          { type: 'text', text: big },
          ...(i % 2 === 1 ? [{ type: 'tool-read_page', toolCallId: `t${i}`, state: 'output-available', output: big }] : []),
        ],
      }) as unknown as UIMessage,
    );
  const pausedAssistant = {
    id: 'paused',
    role: 'assistant',
    parts: [{ type: 'text', text: big }, { type: 'tool-ask_user', toolCallId: 'ask-1', state: 'input-available' }],
  } as unknown as UIMessage;

  const bodySizeFor = async (kind: 'user_message' | 'regenerate' | 'tool_answer', historyLength: number) => {
    fetchWithAuth.mockClear();
    // A fresh envelope per call: a Response body reads once.
    fetchWithAuth.mockImplementation(() => Promise.resolve(envelope()));
    const history = historyOf(historyLength);
    const base =
      kind === 'user_message' ? history
        : kind === 'regenerate' ? [...history, userMessage('again')]
          : [...history, userMessage('ask me'), pausedAssistant];
    const { result, unmount } = mount({ getBaseMessages: () => base });
    await act(async () => {
      if (kind === 'user_message') await result.current.sendMessage(userMessage('next'), 'conv-1');
      else if (kind === 'regenerate') await result.current.regenerate('conv-1');
      else await result.current.addToolResult({ tool: 'ask_user', toolCallId: 'ask-1', output: { answers: ['ok'] }, conversationId: 'conv-1' });
    });
    unmount();
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    return String(requestInit().body).length;
  };

  it.each(['user_message', 'regenerate', 'tool_answer'] as const)(
    'given %s, should send the same body at 1 and at 500 large messages of history',
    async (kind) => {
      const small = await bodySizeFor(kind, 1);
      const huge = await bodySizeFor(kind, 500);

      expect(huge).toBe(small);
      // 500 × ~20–40KB of history would be ~15MB; the turn is a few KB at most.
      expect(huge).toBeLessThan(64 * 1024);
    },
  );
});
