// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '@/imago/ui/test-support/dom';

import { useThreadAgentId } from '@/imago/ui/metal/imago-thread';

const resolved = vi.hoisted(() => ({
  current: { agent: null as { id: string } | null, isLoading: false, error: undefined as Error | undefined, retry: () => {} },
}));
vi.mock('@/components/agents/useResolvedAgent', () => ({ useResolvedAgent: () => resolved.current }));
vi.mock('../chat/SessionChat', () => ({ default: function SessionChat() { return <div data-chat={useThreadAgentId() ?? 'none'} />; } }));

const { default: PaneChat, PAGE_WAIT_MS } = await import('./PaneChat');

const pane = () => mount(<PaneChat sourceNodeId="source-pane" sessionId="s1" conversationId="c1" agentPageId="agent-1" />);

beforeEach(() => {
  resolved.current = { agent: null, isLoading: false, error: undefined, retry: () => {} };
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe('PaneChat', () => {
  test('an agent that will not resolve says so and offers Retry, instead of spinning', () => {
    const retry = vi.fn();
    resolved.current = { agent: null, isLoading: false, error: new Error('Request failed (403)'), retry };
    const root = pane();
    act(() => root.querySelector<HTMLButtonElement>('button')?.click());
    assert({
      given: "an agent page the viewer can't load",
      should: 'name the failure, offer Retry that asks again, and render no chat',
      actual: [root.querySelector('[role="alert"]')?.textContent?.includes("Couldn't open this agent"), retry.mock.calls.length, root.querySelector('[data-chat]')],
      expected: [true, 1, null],
    });
  });

  test('still loading shows the spinner, and a resolved agent its chat', () => {
    resolved.current = { ...resolved.current, isLoading: true };
    const loading = pane().querySelector('[role="alert"]');
    unmountAll();
    resolved.current = { agent: { id: 'agent-1' }, isLoading: false, error: undefined, retry: () => {} };
    assert({
      given: 'a loading agent, then a resolved one',
      should: 'show no failure while loading, then the chat, as a thread with that agent',
      actual: [loading, pane().querySelector<HTMLElement>('[data-chat]')?.dataset['chat']],
      expected: [null, 'agent-1'],
    });
  });

  test("someone else's chat with an unnamed agent is not opened as an Imago chat", () => {
    const root = mount(<PaneChat sourceNodeId="source-pane" sessionId="s1" conversationId="c1" agentPageId={null} agentUnnamed />);
    assert({
      given: 'a chat whose agent the viewer is not told',
      should: 'say it belongs to someone else, and render no chat',
      actual: [root.textContent?.includes('belongs to someone else'), root.querySelector('[data-chat]')],
      expected: [true, null],
    });
  });

  test('a chat whose page is not known waits a little, then says it cannot be opened', () => {
    vi.useFakeTimers();
    const root = mount(<PaneChat sourceNodeId="source-pane" sessionId="s1" conversationId="c1" agentPageId={null} />);
    const alert = () => root.querySelector('[role="alert"]')?.textContent ?? null;
    act(() => { vi.advanceTimersByTime(PAGE_WAIT_MS - 1); });
    const waiting = alert();
    act(() => { vi.advanceTimersByTime(1); });
    assert({
      given: 'a chat with no page, before and after the wait',
      should: 'show no failure while waiting, then say so, and render no chat',
      actual: [waiting, alert()?.includes("Couldn't open this chat"), root.querySelector('[data-chat]')],
      expected: [null, true, null],
    });
  });
});
