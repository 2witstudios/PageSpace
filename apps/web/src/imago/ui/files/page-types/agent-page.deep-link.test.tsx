// @vitest-environment jsdom
import { createElement, createElement as h, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount as mountBare, unmountAll } from '@/imago/ui/test-support/dom';
import { fakeRealtime } from '@/imago/ui/test-support/fake-realtime';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import type { TreePage } from '@/imago/retained/hooks/usePageTree';
import { AgentPage } from './agent-page';

const nav = vi.hoisted(() => ({ search: '' }));

vi.mock('@/imago/routing/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.search),
}));

vi.mock('@/imago/retained-adapters/retained-chat', async () => {
  const { createElement: h } = await import('react');
  return {
    RetainedChat: (props: { conversationId: string | null }) =>
      h('div', { 'data-testid': 'retained-chat', 'data-conversation': props.conversationId }, h('div', { 'data-message-id': 'm-target' }, 'reply')),
  };
});
vi.mock('@/imago/retained-adapters/link', async () => {
  const { createElement: h } = await import('react');
  return { default: (props: { href: string; children?: unknown }) => h('a', { href: props.href }, props.children as never) };
});
vi.mock('@/imago/retained-adapters/agent-settings', () => ({ AgentSettings: () => null }));
vi.mock('@/imago/ui/chat/use-chat-data/use-chat-data', () => ({
  useImagoAgents: () => ({ agents: [], error: null, isLoading: false }),
  useAgentConversations: () => ({ conversations: [], revalidate: async () => undefined, isLoading: false }),
}));

const page = { id: 'a1', driveId: 'd1', title: 'Launch Agent', type: 'AI_CHAT' } as unknown as TreePage;
const props = { page, driveId: 'd1', pageId: 'a1' };

const mount = (node: ReactNode) => mountBare(h(RealtimeProvider, { client: fakeRealtime().client, children: node }));

let scrolled: string[] = [];

beforeEach(() => {
  scrolled = [];
  HTMLElement.prototype.scrollIntoView = function scrollIntoView(this: HTMLElement) {
    scrolled.push(this.getAttribute('data-message-id') ?? '');
  };
});

afterEach(() => {
  unmountAll();
  nav.search = '';
});

describe('AgentPage deep link (SLP-2.1)', () => {
  test('opens the linked conversation on the Chat tab, scrolls to the message and drops the params', async () => {
    nav.search = 'conversationId=c-linked&messageId=m-target&tab=history';
    window.history.replaceState(null, '', `/p/a1?${nav.search}`);

    const container = mount(createElement(AgentPage, props));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const params = new URL(window.location.href).searchParams;
    assert({
      given: 'a notification link naming a conversation and a message',
      should: 'render that conversation in the chat, scroll the message into view, and keep only the tab in the URL',
      actual: {
        conversation: container.querySelector('[data-testid="retained-chat"]')?.getAttribute('data-conversation') ?? null,
        scrolled: scrolled.includes('m-target'),
        conversationParam: params.get('conversationId'),
        messageParam: params.get('messageId'),
        tab: params.get('tab'),
      },
      expected: { conversation: 'c-linked', scrolled: true, conversationParam: null, messageParam: null, tab: 'chat' },
    });
  });

  test('without a link, opens a new conversation as before', () => {
    window.history.replaceState(null, '', '/p/a1');
    const container = mount(createElement(AgentPage, props));
    assert({
      given: 'no deep link',
      should: 'leave the chat on no particular conversation',
      actual: container.querySelector('[data-testid="retained-chat"]')?.getAttribute('data-conversation') ?? null,
      expected: null,
    });
  });
});
