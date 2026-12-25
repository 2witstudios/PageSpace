// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import type { AgentInfo } from '@/types/agent';
import { ChatTurnProvider, PAGE_FIRST_MS, createChatTurn, useChatAfterPage, useListAfterPage, type ChatTurn } from './chat-after-page';

const loads = vi.hoisted(() => ({ asked: [] as string[] }));
vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: async (url: string) => {
    if (url.includes('/messages')) loads.asked.push(url);
    return Response.json({ messages: [{ id: 'm1', role: 'user', parts: [] }], rev: 1 });
  },
}));
vi.mock('@/imago/retained/lib/ai/shared/hooks/useChatSession', () => ({
  useChatSession: () => ({ sendMessage: async () => {}, status: 'ready', error: undefined, clearError: () => {}, regenerate: async () => {}, addToolResult: async () => ({ dispatched: true }) }),
}));
vi.mock('@/imago/retained/hooks/useSocket', () => ({ useSocket: () => null }));
vi.mock('@/imago/retained/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 'me', name: 'Me' } }) }));
vi.mock('@/imago/routing/navigation', () => ({ usePathname: () => '/', useSearchParams: () => new URLSearchParams() }));
vi.mock('@/imago/ui/chat/use-chat-data/use-chat-data', () => ({ useImagoPageId: () => null }));

import { useConversationMessagesStore } from '@/imago/retained/stores/useConversationMessagesStore';
import { conversationMessagesActions } from '@/imago/retained/hooks/conversationMessagesActions';
import { loadAgentConversationMessages } from '@/imago/retained/hooks/conversationMessagesLoaders';
import { useAgentSessionChat } from '@/imago/retained/components/agents/chat/useAgentSessionChat';
import { useAssistantSessionChat } from '@/imago/retained/components/agents/chat/useAssistantSessionChat';

const AGENT = { id: 'a1', title: 'Agent', driveId: 'd1', driveName: '' } as AgentInfo;
const statusOf = (id: string) => useConversationMessagesStore.getState().byConversationId[id]?.loadStatus;
const messagesOf = (id: string) => conversationMessagesActions.getEntry(id).messages.map((message) => message.id);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const under = (turn: ChatTurn | null) => ({ wrapper: ({ children }: { children: ReactNode }) => createElement(ChatTurnProvider, { value: turn }, children) });

beforeEach(() => {
  vi.useFakeTimers();
  loads.asked.length = 0;
  useConversationMessagesStore.setState({ byConversationId: {} });
});
afterEach(() => vi.useRealTimers());

describe('the messages of a chat behind a page', () => {
  test('a page that never says it is showing', async () => {
    void loadAgentConversationMessages('a1', 'c1', createChatTurn());
    await pass(PAGE_FIRST_MS - 1);
    const before = [loads.asked.length, statusOf('c1')];
    await pass(1);
    assert({
      given: 'a page that failed, is slow or has no text',
      should: 'load the messages when the time limit is up, and be loading until then',
      actual: [before, loads.asked.length, statusOf('c1'), messagesOf('c1')],
      expected: [[0, 'loading'], 1, 'loaded', ['m1']],
    });
  });

  test('a page that shows, or a chat that is opened, first', async () => {
    const turn = createChatTurn();
    void loadAgentConversationMessages('a1', 'c1', turn);
    await pass(100);
    turn.take();
    await pass(0);
    void loadAgentConversationMessages('a1', 'c2', turn);
    await pass(0);
    assert({
      given: 'the turn taken before the time limit',
      should: 'load the messages at once, and those of every later chat too',
      actual: [statusOf('c1'), statusOf('c2')],
      expected: ['loaded', 'loaded'],
    });
  });

  test('what arrives meanwhile', async () => {
    const turn = createChatTurn();
    void loadAgentConversationMessages('a1', 'c1', turn);
    conversationMessagesActions.applyConfirmedMessage('c1', { id: 'm2', role: 'assistant', parts: [] }, 2);
    const waiting = messagesOf('c1');
    turn.take();
    await pass(0);
    assert({
      given: 'a finished reply while the messages wait',
      should: 'have it at once, and keep it when the messages load',
      actual: [waiting, messagesOf('c1')],
      expected: [['m2'], ['m1', 'm2']],
    });
  });

  test('a newer load', async () => {
    const turn = createChatTurn();
    void loadAgentConversationMessages('a1', 'c1', turn);
    await loadAgentConversationMessages('a1', 'c1');
    turn.take();
    await pass(0);
    assert({ given: 'the same chat loaded by something else while it waits', should: 'not ask a second time', actual: [loads.asked.length, statusOf('c1')], expected: [1, 'loaded'] });
  });

  test('which chats wait', async () => {
    const turn = createChatTurn();
    renderHook(() => useAgentSessionChat({ agent: AGENT, conversationId: 'agent-chat' }), under(turn));
    renderHook(() => useAssistantSessionChat({ conversationId: 'global-chat', driveId: null }), under(turn));
    renderHook(() => useAgentSessionChat({ agent: AGENT, conversationId: 'desktop-chat' }), under(null));
    await pass(0);
    const before = loads.asked.map((url) => /[a-z]+-chat/.exec(url)?.[0]);
    turn.take();
    await pass(0);
    assert({
      given: 'chats given a turn, and one given none',
      should: 'load only the one without at once, and the others once each on their turn',
      actual: [before, loads.asked.map((url) => /[a-z]+-chat/.exec(url)?.[0]).sort()],
      expected: [['desktop-chat'], ['agent-chat', 'desktop-chat', 'global-chat']],
    });
  });
});

describe('useChatAfterPage', () => {
  const PAGE = { hydrated: true, pageInFront: true, chatShown: false };
  const CHAT = { hydrated: true, pageInFront: false, chatShown: true };
  const LIST = { hydrated: true, pageInFront: false, chatShown: false };
  const start = (screen: typeof PAGE) => renderHook((props: typeof PAGE) => useChatAfterPage(props), { initialProps: screen });
  const taken = async (turn: ChatTurn | null) => {
    let done = false;
    void turn?.wait().then(() => { done = true; });
    await pass(0);
    return done;
  };

  test('the first screen settles it', () => {
    const later = start(CHAT);
    later.rerender(PAGE);
    const served = start({ ...PAGE, hydrated: false });
    const beforeHydration = served.result.current;
    served.rerender(PAGE);
    assert({
      given: 'a first screen that is the chat, a list, a page, or a page once hydrated',
      should: 'make the chat wait only behind a page, and never for a page opened later',
      actual: [start(CHAT).result.current, start(LIST).result.current, start(PAGE).result.current !== null, later.result.current, beforeHydration, served.result.current !== null],
      expected: [null, null, true, null, null, true],
    });
  });

  test('opening the chat', async () => {
    const { result, rerender } = start(PAGE);
    const before = await taken(result.current);
    rerender({ ...PAGE, pageInFront: false, chatShown: true });
    assert({ given: 'the chat opened before the page shows', should: 'end the wait', actual: [before, await taken(result.current)], expected: [false, true] });
  });
});

describe('useListAfterPage', () => {
  type Behind = Parameters<typeof useListAfterPage>[0];
  const start = (behind: Behind) => renderHook((props: Behind) => useListAfterPage(props), { initialProps: behind });
  const step = (ms: number) => act(() => pass(ms));

  test('the page says its text is showing', async () => {
    const turn = createChatTurn();
    const { result } = start({ turn, pageInFront: true });
    await step(100);
    const before = result.current;
    turn.take();
    await step(0);
    assert({ given: 'a list behind a page that then shows', should: 'draw the list after it', actual: [before, result.current], expected: [false, true] });
  });

  test('a page that never says so', async () => {
    const { result } = start({ turn: createChatTurn(), pageInFront: true });
    await step(PAGE_FIRST_MS - 1);
    const before = result.current;
    await step(1);
    assert({ given: 'a page that failed, is slow or has no text', should: 'draw the list when the time limit is up', actual: [before, result.current], expected: [false, true] });
  });

  test('opening the list early', () => {
    const seen: boolean[] = [];
    const turn = createChatTurn();
    const { rerender } = renderHook((props: Behind) => { seen.push(useListAfterPage(props)); }, { initialProps: { turn, pageInFront: true } });
    const waiting = seen.splice(0);
    rerender({ turn, pageInFront: false });
    const opened = seen.splice(0);
    rerender({ turn, pageInFront: true });
    assert({
      given: 'the list opened while it waits, then a page opened from it',
      should: 'draw it from the very first render on, and keep it',
      actual: [waiting.includes(true), opened.includes(false), seen.includes(false)],
      expected: [false, false, false],
    });
  });

  test('no page in front', () => {
    assert({ given: 'a desktop, or a phone that opened on a list', should: 'draw the list at once', actual: start({ turn: null, pageInFront: false }).result.current, expected: true });
  });
});
