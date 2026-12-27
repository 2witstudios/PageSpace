// @vitest-environment jsdom
import { createElement as h, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ANCHORS } from '@/imago/ui/onboarding/tour/tour-stops';
import { click, mount as mountBare, unmountAll } from '@/imago/ui/test-support/dom';
import { fakeRealtime } from '@/imago/ui/test-support/fake-realtime';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import { getUiState } from '@/imago/ui/store/store';
import { dispatch, transactions } from '@/imago/ui/store/transactions';
import type { TreePage } from '@/hooks/usePageTree';
import { useSettingsSubnavStore } from '@/imago/ui/files/settings-subnav/settings-subnav-store';
import { AgentPage, agentCategoryFrom, agentSettingsItems, agentViewFrom } from './agent-page';

vi.mock('@/imago/retained-adapters/retained-chat', async () => {
  const { createElement: h } = await import('react');
  return {
    RetainedChat: (props: { agentId: string | null; conversationId: string | null; isolated?: boolean }) =>
      h('div', {
        'data-testid': 'retained-chat',
        'data-agent': props.agentId,
        'data-conversation': props.conversationId,
        'data-isolated': String(props.isolated === true),
      }),
  };
});

vi.mock('@/imago/retained-adapters/link', async () => {
  const { createElement: h } = await import('react');
  return {
    default: (props: { href: string; className?: string; children?: unknown }) =>
      h('a', { href: props.href, className: props.className }, props.children as never),
  };
});

vi.mock('@/imago/retained-adapters/agent-settings', async () => {
  const { createElement: h } = await import('react');
  return {
    AgentSettings: (props: { pageId: string; category: string; categoryTitle: string }) =>
      h('div', { 'data-testid': 'agent-settings', 'data-agent': props.pageId, 'data-category': props.category, 'data-title': props.categoryTitle }),
  };
});

const builtin = vi.hoisted(() => ({ agents: [] as Array<{ key: string; pageId: string }> }));
vi.mock('@/imago/ui/chat/use-chat-data/use-chat-data', () => ({
  useImagoAgents: () => ({ agents: builtin.agents }),
  useAgentConversations: () => ({
    conversations: [
      {
        id: 'c1',
        title: 'What is still blocking the beta?',
        preview: 'Two items: the status page copy and the invite-flow load test.',
        createdAt: '2026-10-11T09:00:00.000Z',
        updatedAt: '2026-10-11T09:00:00.000Z',
        messageCount: 4,
        isShared: true,
        isOwner: true,
        sessionId: null,
        lastMessage: { role: 'assistant', timestamp: '2026-10-11T09:00:00.000Z' },
      },
      {
        id: 'c2',
        title: 'Draft the waitlist email',
        preview: 'Here is a first pass in Brand Voice.',
        createdAt: '2026-10-10T09:00:00.000Z',
        updatedAt: '2026-10-10T09:00:00.000Z',
        messageCount: 2,
        isShared: false,
        isOwner: true,
        sessionId: null,
        lastMessage: { role: 'assistant', timestamp: '2026-10-10T09:00:00.000Z' },
      },
    ],
    revalidate: async () => undefined,
    isLoading: false,
  }),
}));

let realtime = fakeRealtime();
const mount = (node: ReactNode) => mountBare(h(RealtimeProvider, { client: realtime.client, children: node }));

beforeEach(() => {
  builtin.agents = [];
  realtime = fakeRealtime();
  window.history.replaceState(null, '', '/');
  useSettingsSubnavStore.setState({ open: true });
});

afterEach(unmountAll);

const page = { id: 'a1', driveId: 'd1', title: 'Launch Agent', type: 'AI_CHAT' } as unknown as TreePage;
const props = { page, driveId: 'd1', pageId: 'a1' };

const strip = (container: HTMLElement) => container.querySelector('[role="toolbar"][aria-label="Agent views"]');
const tabs = (container: HTMLElement) => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tablist"][aria-label="Agent"] [role="tab"]'));

describe('Agent views strip on a phone', () => {
  test('uses short labels that fit the width', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
    const container = mount(h(AgentPage, props));
    const actual = {
      tabs: tabs(container).map((tab) => tab.textContent),
      names: tabs(container).map((tab) => tab.getAttribute('aria-label')),
      link: strip(container)?.querySelector('a')?.textContent,
    };
    vi.unstubAllGlobals();
    assert({
      given: 'an agent page on a phone',
      should: 'show a short Settings tab still named after the agent, and no words in the Open in Agents link',
      actual,
      expected: { tabs: ['Chat', 'History', 'Settings'], names: [null, null, 'Launch Agent settings'], link: '' },
    });
  });
});

describe('agentViewFrom', () => {
  test('reads a known tab from the URL and falls back to Chat', () => {
    assert({
      given: 'the tab values chat, history, settings, an unknown value and none',
      should: 'name the matching view, with Chat as the fallback',
      actual: ['history', 'settings', 'nope', null].map(agentViewFrom),
      expected: ['history', 'settings', 'chat', 'chat'],
    });
  });
});

describe('agentSettingsItems', () => {
  test('hides ordinary-agent access settings for built-in Imago, including old links', () => {
    assert({
      given: 'the built-in assistant and an old Access settings link',
      should: 'render Preferences and omit the Access category',
      actual: {
        category: agentCategoryFrom('access', true),
        titles: agentSettingsItems(true).map(({ title }) => title),
      },
      expected: {
        category: 'behavior',
        titles: ['Preferences', 'Environments', 'Integrations', 'Accounts', 'Scheduled', 'Dreams'],
      },
    });
  });

  test('lists the seven categories in board order', () => {
    assert({
      given: 'the Settings tab rows',
      should: 'list Behavior, Access, Tools, Integrations, Accounts, Scheduled and Dreams with the board copy',
      actual: agentSettingsItems().map((item) => item.title),
      expected: ['Behavior', 'Access', 'Tools', 'Integrations', 'Accounts', 'Scheduled', 'Dreams'],
    });
  });

  test('names the Scheduled category from the address (SLP-1.4)', () => {
    assert({
      given: 'category=scheduled',
      should: 'open the Scheduled category',
      actual: agentCategoryFrom('scheduled'),
      expected: 'scheduled',
    });
  });
});

describe('AgentPage', () => {
  test('renders the 44px Agent views strip with Chat, History and settings tabs', () => {
    const container = mount(h(AgentPage, props));
    assert({
      given: 'an agent page',
      should: 'render the Agent views toolbar with a tablist named Agent',
      actual: {
        toolbar: strip(container) !== null,
        tabs: tabs(container).map((button) => button.textContent),
      },
      expected: { toolbar: true, tabs: ['Chat', 'History', 'Launch Agent settings'] },
    });
  });

  test('offers Open in Agents and Start a new conversation in the strip', () => {
    const container = mount(h(AgentPage, props));
    const toolbar = strip(container);
    assert({
      given: 'an agent page',
      should: 'show Open in Agents and a Start a new conversation button',
      actual: {
        openInAgents: Array.from(toolbar?.querySelectorAll('a') ?? []).some((a) => a.textContent === 'Open in Agents'),
        newConversation: toolbar?.querySelector('button[aria-label="Start a new conversation"]') !== null,
      },
      expected: { openInAgents: true, newConversation: true },
    });
  });

  test('the tab the tour points at', () => {
    const container = mount(h(AgentPage, props));
    assert({
      given: 'the tour’s stop about changing an agent',
      should: 'find the settings tab, and only that',
      actual: [...container.querySelectorAll(ANCHORS.agentSettings)].map((found) => tabs(container).indexOf(found as HTMLButtonElement)),
      expected: [2],
    });
  });

  test('opens on the Chat tab and selects the tab in the URL', () => {
    const container = mount(h(AgentPage, props));
    const history = tabs(container)[1];
    if (history) click(history);
    assert({
      given: 'a click on the History tab',
      should: 'mark History selected and write tab=history into the URL',
      actual: {
        selected: tabs(container).map((button) => button.getAttribute('aria-selected')),
        url: new URL(window.location.href).searchParams.get('tab'),
      },
      expected: { selected: ['false', 'true', 'false'], url: 'history' },
    });
  });

  test('shows the Chat view with no conversation until one is picked', () => {
    const container = mount(h(AgentPage, props));
    const chat = container.querySelector('[data-testid="retained-chat"]');
    assert({
      given: 'a fresh agent page on the Chat tab',
      should: 'mount the chat for this agent with no conversation selected',
      actual: { agent: chat?.getAttribute('data-agent'), conversation: chat?.getAttribute('data-conversation') },
      expected: { agent: 'a1', conversation: null },
    });
  });

  test('an open conversation its owner stops sharing', () => {
    const container = mount(h(AgentPage, props));
    const shown = () => container.querySelector('[data-testid="retained-chat"]')?.getAttribute('data-conversation') ?? null;
    click(tabs(container)[1]!);
    click(Array.from(container.querySelectorAll<HTMLElement>('*')).filter((node) => node.textContent === 'What is still blocking the beta?').at(-1)!);
    const opened = shown();
    realtime.emit('access_revoked', { room: 'conv:c2', reason: 'conversation_unshared' });
    const afterAnother = shown();
    realtime.emit('access_revoked', { room: 'conv:c1', reason: 'conversation_unshared' });
    assert({
      given: 'another conversation unshared, then the open one',
      should: 'keep the open conversation for the first, and return to a new chat for the second',
      actual: [opened, afterAnother, shown()],
      expected: ['c1', 'c1', null],
    });
  });

  test('lists conversations with title, preview, a Shared switch and Delete on the History tab', () => {
    window.history.replaceState(null, '', '/?tab=history');
    const container = mount(h(AgentPage, props));
    const text = container.textContent ?? '';
    const shared = container.querySelector('button[role="switch"][aria-label="Share What is still blocking the beta?"]');
    const deleteButton = container.querySelector('button[aria-label="Delete Draft the waitlist email"]');
    assert({
      given: 'the History tab with two conversations',
      should: 'show the heading, previews, a Shared switch per owned conversation and a Delete button',
      actual: {
        heading: text.includes('Conversations'),
        preview: text.includes('Here is a first pass in Brand Voice.'),
        sharedOn: shared?.getAttribute('aria-checked'),
        deleteButton: deleteButton !== null,
      },
      expected: { heading: true, preview: true, sharedOn: 'true', deleteButton: true },
    });
  });

  test('has no Shared switch in the history of the built-in Imago page', () => {
    builtin.agents = [{ key: 'imago', pageId: 'a1' }];
    window.history.replaceState(null, '', '/?tab=history');
    const container = mount(h(AgentPage, props));
    assert({
      given: 'the History tab of the built-in Imago page',
      should: 'list the conversations without a Shared switch',
      actual: {
        listed: (container.textContent ?? '').includes('What is still blocking the beta?'),
        switches: container.querySelectorAll('button[role="switch"]').length,
      },
      expected: { listed: true, switches: 0 },
    });
  });

  test('restores the tab named in the URL on mount', () => {
    window.history.replaceState(null, '', '/?tab=settings');
    const container = mount(h(AgentPage, props));
    assert({
      given: 'a page address carrying tab=settings',
      should: 'open the Settings tab',
      actual: tabs(container).map((button) => button.getAttribute('aria-selected')),
      expected: ['false', 'false', 'true'],
    });
  });

  test('renders the seven category rows on the Settings tab', () => {
    window.history.replaceState(null, '', '/?tab=settings');
    const container = mount(h(AgentPage, props));
    const text = container.textContent ?? '';
    assert({
      given: 'the Settings tab',
      should: 'render the Agent settings heading and the seven category rows',
      actual: {
        heading: text.includes('Agent settings'),
        rows: ['Behavior', 'Access', 'Tools', 'Integrations', 'Accounts', 'Scheduled', 'Dreams'].every((title) => text.includes(title)),
      },
      expected: { heading: true, rows: true },
    });
  });

  test('does not mount the chat on the Settings tab', () => {
    window.history.replaceState(null, '', '/?tab=settings');
    const container = mount(h(AgentPage, props));
    assert({
      given: 'the Settings tab',
      should: 'not render the chat in the Settings view',
      actual: container.querySelector('[data-testid="retained-chat"]'),
      expected: null,
    });
  });
});

describe('AgentPage entry and the Imago column (IMC-3.11)', () => {
  test('leaves the Imago sidebar open', () => {
    dispatch(transactions.expandImago, undefined);
    mount(h(AgentPage, props));
    assert({
      given: 'the viewer entering an agent page with Imago open',
      should: 'keep the sidebar docked',
      actual: getUiState().resources.imagoCollapsed,
      expected: false,
    });
  });

  test('keeps the middle chat isolated from the Imago column', () => {
    const container = mount(h(AgentPage, props));
    assert({
      given: 'the Chat tab of an agent page',
      should: 'mount the chat isolated from the shared selection',
      actual: container.querySelector('[data-testid="retained-chat"]')?.getAttribute('data-isolated'),
      expected: 'true',
    });
  });

  test('leaves Imago folded when the viewer folded it before entering', () => {
    dispatch(transactions.collapseImago, undefined);
    mount(h(AgentPage, props));
    assert({
      given: 'Imago folded by the viewer, then an agent page entered',
      should: 'not unfold it',
      actual: getUiState().resources.imagoCollapsed,
      expected: true,
    });
  });
});

describe('agentCategoryFrom', () => {
  test('reads a known category from the URL and falls back to Behavior', () => {
    assert({
      given: 'the category values tools, a made-up value and none',
      should: 'name the matching category, with Behavior as the fallback',
      actual: ['tools', 'nope', null].map((value) => agentCategoryFrom(value)),
      expected: ['tools', 'behavior', 'behavior'],
    });
  });
});

describe('AgentPage settings sub-nav', () => {
  const settingsNav = (container: HTMLElement) => container.querySelector('nav[aria-label="Agent settings"]');
  const navRows = (container: HTMLElement) =>
    Array.from(settingsNav(container)?.querySelectorAll<HTMLButtonElement>('button:not([aria-label])') ?? []);

  test('renders a persistent Agent settings nav beside the Behavior form by default', () => {
    window.history.replaceState(null, '', '/?tab=settings');
    const container = mount(h(AgentPage, props));
    assert({
      given: 'the Settings tab with no category in the URL',
      should: 'render the Agent settings nav with Behavior current and its form beside it',
      actual: {
        nav: settingsNav(container) !== null,
        current: navRows(container).map((row) => row.getAttribute('aria-current')),
        form: container.querySelector('[data-testid="agent-settings"]')?.getAttribute('data-category'),
      },
      expected: { nav: true, current: ['page', null, null, null, null, null, null], form: 'behavior' },
    });
  });

  test('opens the category named in the URL', () => {
    window.history.replaceState(null, '', '/?tab=settings&category=tools');
    const container = mount(h(AgentPage, props));
    assert({
      given: 'a page address carrying category=tools',
      should: 'mark the Tools row current and pass tools to the form',
      actual: {
        current: navRows(container).map((row) => row.getAttribute('aria-current')),
        form: container.querySelector('[data-testid="agent-settings"]')?.getAttribute('data-category'),
        title: container.querySelector('[data-testid="agent-settings"]')?.getAttribute('data-title'),
      },
      expected: { current: [null, null, 'page', null, null, null, null], form: 'tools', title: 'Tools' },
    });
  });

  test('selecting a row shows that category and writes it to the URL', () => {
    window.history.replaceState(null, '', '/?tab=settings');
    const container = mount(h(AgentPage, props));
    const access = navRows(container)[1];
    if (access) click(access);
    assert({
      given: 'a click on the Access row',
      should: 'show the Access form and write category=access into the URL',
      actual: {
        form: container.querySelector('[data-testid="agent-settings"]')?.getAttribute('data-category'),
        url: new URL(window.location.href).searchParams.get('category'),
        tab: new URL(window.location.href).searchParams.get('tab'),
      },
      expected: { form: 'access', url: 'access', tab: 'settings' },
    });
  });

  test('selecting Scheduled shows the scheduled wakeups for this agent (SLP-1.4)', () => {
    window.history.replaceState(null, '', '/?tab=settings');
    const container = mount(h(AgentPage, props));
    const scheduled = navRows(container)[5];
    if (scheduled) click(scheduled);
    assert({
      given: 'a click on the Scheduled row',
      should: 'show the Scheduled category for this agent and write category=scheduled into the URL',
      actual: {
        form: container.querySelector('[data-testid="agent-settings"]')?.getAttribute('data-category'),
        title: container.querySelector('[data-testid="agent-settings"]')?.getAttribute('data-title'),
        url: new URL(window.location.href).searchParams.get('category'),
      },
      expected: { form: 'scheduled', title: 'Scheduled', url: 'scheduled' },
    });
  });

  test('collapses to a Show settings menu button and back', () => {
    window.history.replaceState(null, '', '/?tab=settings');
    const container = mount(h(AgentPage, props));
    const close = container.querySelector<HTMLButtonElement>('button[aria-label="Close settings menu"]');
    if (close) click(close);
    const collapsed = {
      nav: settingsNav(container) === null,
      show: container.querySelector('button[aria-label="Show settings menu"]') !== null,
      form: container.querySelector('[data-testid="agent-settings"]') !== null,
    };
    const show = container.querySelector<HTMLButtonElement>('button[aria-label="Show settings menu"]');
    if (show) click(show);
    assert({
      given: 'Close settings menu then Show settings menu',
      should: 'hide the nav with the form still shown, then bring the nav back',
      actual: { collapsed, reopened: settingsNav(container) !== null },
      expected: { collapsed: { nav: true, show: true, form: true }, reopened: true },
    });
  });
});
