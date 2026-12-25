// @vitest-environment jsdom
import { act, isValidElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { click, mount, unmountAll } from '@/imago/ui/test-support/dom';
import { fakeWeb, type FakeRoute } from '@/imago/ui/test-support/fake-web';
import { createInitialState } from '@/imago/ui/store/state';
import { setUiState, getUiState } from '@/imago/ui/store/store';
import { dispatch, transactions } from '@/imago/ui/store/transactions';
import { useRetainedChatSelection } from '@/imago/retained-adapters/session-selection';
import { openInImagoChat } from '@/imago/retained-adapters/open-in-imago-chat';
import { stageFor } from '@/imago/ui/frame/stage/stage';
import { pointers, conversationsPage, agentConversation, driveAgentsBody } from '../chat-model/fixtures';
import { chatPaths } from '../chat-api/chat-api';

// This suite checks the shell/host contract; the retained pipeline and input
// have their own behavioral suites and real-server browser coverage in 36.
const host = vi.hoisted(() => ({ props: null as { agentId: string | null; conversationId: string | null; resolving: boolean; name: string; placeholder?: string; aboveComposer?: ReactNode; column?: string; firstRun?: unknown; starters?: readonly string[] } | null }));
vi.mock('@/imago/retained-adapters/retained-chat', () => ({ RetainedChat: (props: NonNullable<typeof host.props>) => { host.props = props; return <div data-retained-host="" />; } }));
// Imago's Model section reuses classic's selector inside a themed retained surface; both have
// their own suites. Here the section only has to be there while Imago is picked.
vi.mock('@/imago/retained-adapters/retained-provider', () => ({ RetainedSurface: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/imago/retained/components/ai/chat/input/ProviderModelSelector', () => ({ ProviderModelSelector: () => <div data-model-selector="" /> }));
// The drive's tree names an agent's folder in its picker row.
vi.mock('@/hooks/usePageTree', () => ({ usePageTree: () => ({ tree: [{ id: 'f-launch', title: 'Launch', children: [] }] }) }));
const toasts = vi.hoisted(() => ({ said: vi.fn() }));
vi.mock('../../frame/drives/scope-switch', () => ({ ScopeSwitch: () => <button type="button">Drive choice</button> }));
vi.mock('sonner', () => ({ toast: { success: toasts.said, error: toasts.said } }));
const sourceRead = vi.hoisted(() => vi.fn());
vi.mock('@/imago/retained/hooks/useConversationSpend', () => ({ useConversationSpend: (conversationId: string | null, scope: unknown) => { sourceRead(conversationId, scope); return { spend: { options: [{ source: 'drive_wallet', walletId: 'drive', label: 'Other wallet', remainingCredits: '300' }, { source: 'own_credits', walletId: 'own', label: 'Your credits', remainingCredits: '900' }], resolved: { kind: 'spend', source: 'own_credits', walletId: 'own', fallbackApplied: false, fallbackFrom: null } }, choose: vi.fn(), isPending: false }; }, useDriveSpend: () => ({ spend: null }) }));
import { useSpendContextStore } from '@/stores/useSpendContextStore';
import { FIRST_RUN_WAIT } from '@/imago/ui/onboarding/first-conversation/use-first-conversation';
const { ChatPane } = await import('./chat-pane');
beforeEach(() => { useSpendContextStore.setState({ entries: [], active: null }); setUiState(createInitialState()); host.props = null; useRetainedChatSelection.getState().select(null); });
afterEach(unmountAll);
const settle = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); }); };
function show(path = '/d1', conversations = [agentConversation('c1')], overrides: Record<string, FakeRoute> = {}) {
  const web = fakeWeb({
    [`GET ${chatPaths.builtinAgents}`]: () => Response.json(pointers()),
    [`GET ${chatPaths.conversations('p-imago', 0)}`]: () => Response.json(conversationsPage(conversations)),
    [`GET ${chatPaths.driveAgents('d1')}`]: () => Response.json(driveAgentsBody([])),
    'GET /api/pages/p1/breadcrumbs': () => Response.json([{ id: 'p1', title: 'Brief' }]),
    ...overrides,
  });
  const container = mount(<ImagoSWRProvider client={web.client}><ChatPane stage={stageFor(path)} driveName="Alpha" homeDriveId="d1" /></ImagoSWRProvider>);
  return { container, web };
}
describe('persistent chat orchestration', () => {
  it('mounts exactly one retained host with the provisioned agent and latest conversation', async () => {
    const { container } = show(); await settle();
    expect(container.querySelectorAll('[data-retained-host]')).toHaveLength(1);
    expect(host.props).toMatchObject({ agentId: 'p-imago', conversationId: 'c1', name: 'Imago', resolving: false, placeholder: 'Ask anything…' });
    expect(isValidElement(host.props?.aboveComposer)).toBe(true);
  });
  it('says by the message box what Imago is looking at, in the chat section only', async () => {
    const said = async (path: string) => {
      show(path); await settle();
      const text = mount(<>{host.props?.aboveComposer}</>).textContent ?? '';
      unmountAll();
      return text.includes('Imago is looking at:');
    };
    expect([await said('/d1?scope=all'), await said('/d1/files/p1')]).toEqual([true, false]);
  });
  it('keeps explicit history selection and the draft through object navigation', async () => {
    dispatch(transactions.openConversation, 'c2'); dispatch(transactions.setChatDraft, 'Unsent draft');
    show('/d1/files/p1'); await settle();
    expect(host.props?.conversationId).toBe('c2');
    expect(getUiState().resources.chatDraft).toBe('Unsent draft');
    expect(host.props?.placeholder).toBe('Ask about Brief…');
  });
  it('passes a new thread to the host without displaying an older conversation', async () => {
    dispatch(transactions.startNewChat, undefined); show(); await settle();
    expect(host.props?.conversationId).toBeNull();
    expect(host.props?.resolving).toBe(false);
  });
  it('does not fetch messages through the obsolete summary renderer', async () => {
    const { web } = show(); await settle();
    expect(web.requests.some(request => request.url.includes('/messages'))).toBe(false);
  });
  it('uses dense context beside a settings screen without changing the selected agent', async () => {
    dispatch(transactions.selectAgent, { id: 'p-imago', title: 'Imago' });
    const { container } = show('/d1/settings/general'); await settle();
    expect(container.querySelector('aside[aria-label="Imago"]')?.getAttribute('data-density')).toBe('dense');
    expect(host.props?.agentId).toBe('p-imago');
  });

  it('is roomy on the settings nav alone, where Imago is the ground', async () => {
    const { container } = show('/d1/settings'); await settle();
    expect(container.querySelector('aside[aria-label="Imago"]')?.getAttribute('data-density')).toBe('roomy');
  });

  // The scroller is the chat's own, inside this host: a centred host made the scroller the
  // centred column, its scrollbar mid-screen and the gutters dead to the wheel.
  it('fills the pane with the roomy chat host and centres only its content', async () => {
    const { container } = show('/d1/settings'); await settle();
    const hostClass = container.querySelector('[data-retained-host]')?.parentElement?.className.split(' ');
    expect(hostClass).toEqual(['h-full', 'min-h-0']);
    expect(host.props?.column).toBe('mx-auto w-full max-w-imago-ground');
  });

  it('leaves the docked chat as it was: a host that fills its column, and no column of its own', async () => {
    const { container } = show('/d1/settings/general'); await settle();
    expect(container.querySelector('[data-retained-host]')?.parentElement?.className).toBe('h-full min-h-0');
    expect(host.props?.column).toBe('');
  });
});

const radio = (container: HTMLElement, title: string): HTMLButtonElement => {
  const row = [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Agent"] [role="radio"]')].find((entry) => entry.textContent?.startsWith(title));
  if (row === undefined) throw new Error(`no ${title} row`);
  return row;
};
const summary = (container: HTMLElement) => container.querySelector('aside > header summary')?.getAttribute('aria-label');

it.each([
  ['support', 'Support', 'Support'],
  [null, undefined, 'Imago'],
] as const)('names the retained %s session and lets Imago clear it', async (id, agentTitle, shown) => {
  useRetainedChatSelection.getState().select({ sessionId: 'w1', conversationId: 's1', agentId: id, agentTitle, driveId: 'd1', isReadOnly: false });
  const { container } = show('/d1/agents'); await settle();
  expect(summary(container)).toBe(`Choose agent: ${shown}`);
  // The retained global session IS Imago: its row is the checked one, never a second "Chosen" Imago.
  expect(radio(container, shown).getAttribute('aria-checked')).toBe('true');
  expect(container.querySelectorAll('[role="radio"]').length).toBe(container.querySelectorAll('[role="radio"][aria-checked]').length);
  await act(async () => { radio(container, 'Imago').click(); });
  await settle();
  expect(useRetainedChatSelection.getState().selection).toBeNull();
  expect(getUiState().resources.chatAgent).toBeNull();
  expect(summary(container)).toBe('Choose agent: Imago');
  expect(radio(container, 'Imago').getAttribute('aria-checked')).toBe('true');
});

describe('the agent picker in the head', () => {
  function withAgents() {
    const web = fakeWeb({
      [`GET ${chatPaths.builtinAgents}`]: () => Response.json(pointers()),
      [`GET ${chatPaths.conversations('p-imago', 0)}`]: () => Response.json(conversationsPage([agentConversation('c1')])),
      [`GET ${chatPaths.conversations('a1', 0)}`]: () => Response.json(conversationsPage([agentConversation('k1')])),
      [`GET ${chatPaths.driveAgents('d1')}`]: () => Response.json(driveAgentsBody([{ id: 'a1', title: 'Launch Agent', aiModel: 'claude-sonnet-5-5', parentId: 'f-launch' }])),
    });
    return mount(<ImagoSWRProvider client={web.client}><ChatPane stage={stageFor('/d1')} driveName="Alpha" homeDriveId="d1" /></ImagoSWRProvider>);
  }

  it('offers Imago with its Model section, then the drive’s agents, and switches agent', async () => {
    const container = withAgents(); await settle();
    const groups = [...container.querySelectorAll('[role="radiogroup"] [role="radio"]')].map((row) => row.textContent);
    expect(groups).toEqual(['ImagoGlobal · your chosen modelActive', 'Launch Agentclaude-sonnet-5-5 · Launch']);
    expect(container.textContent).toContain('Agents in Alpha');
    expect(container.querySelector('[data-model-selector]')).not.toBeNull();
    expect(container.querySelector('a[href="/d1/agents"]')?.textContent).toBe('All agents');
    await act(async () => { radio(container, 'Launch Agent').click(); });
    await settle();
    expect(getUiState().resources.chatAgent).toEqual({ id: 'a1', title: 'Launch Agent' });
    expect(summary(container)).toBe('Choose agent: Launch Agent');
    expect(host.props?.agentId).toBe('a1');
    expect(container.querySelector('[data-model-selector]')).toBeNull();
  });
});

describe('History and New chat in the head', () => {
  it('toggles the History view and opens a new chat, clearing a retained session', async () => {
    const { container } = show(); await settle();
    const history = container.querySelector<HTMLButtonElement>('button[aria-label="Chat history"]')!;
    expect(history.getAttribute('aria-pressed')).toBe('false');
    click(history);
    expect(getUiState().resources.chatView).toBe('history');
    expect(container.querySelector('button[aria-label="Chat history"]')?.getAttribute('aria-pressed')).toBe('true');
    useRetainedChatSelection.getState().select({ sessionId: 'w1', conversationId: 's1', agentId: 'support', agentTitle: 'Support', driveId: 'd1', isReadOnly: false });
    click(container.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!);
    await settle();
    expect(useRetainedChatSelection.getState().selection).toBeNull();
    expect(getUiState().resources).toMatchObject({ chatNew: true, chatConversationId: null, chatView: 'thread' });
    expect(host.props?.conversationId).toBeNull();
  });

  it('opens a conversation from History over one shown without a session (IMX-4.6)', async () => {
    dispatch(transactions.toggleChatHistory, undefined);
    openInImagoChat({ sessionId: null, conversationId: 'past', agentId: null, driveId: null, isReadOnly: false });
    const { container } = show(); await settle();
    expect(container.querySelector('[data-retained-host]')?.parentElement?.hidden).toBe(false);
    click(container.querySelector<HTMLButtonElement>('button[aria-label="Chat history"]')!);
    await settle();
    const row = container.querySelector<HTMLButtonElement>('ul[role="list"] li > button')!;
    expect(row.className).not.toContain('bg-accent-soft');
    click(row);
    await settle();
    expect(useRetainedChatSelection.getState().selection).toBeNull();
    expect(host.props?.conversationId).toBe('c1');
  });

  it.each([
    ['leaves the open chat once it is deleted', 200, null, 'Chat deleted.'],
    ['keeps the open chat and says so when the delete fails', 500, 'c1', 'Could not delete this chat.'],
  ])('from History, %s (IMX-4.10)', async (_, status, shown, message) => {
    const { container } = show('/d1', [agentConversation('c1'), agentConversation('c2')], {
      'DELETE /api/ai/page-agents/p-imago/conversations/c1': () => Response.json({}, { status }),
    });
    await settle();
    act(() => { dispatch(transactions.toggleChatHistory, undefined); });
    const remove = container.querySelector<HTMLElement>('[aria-label^="Delete "]');
    if (remove === null) throw new Error('no Delete in History');
    click(remove);
    const confirm = [...document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')].find((button) => button.textContent === 'Delete');
    if (confirm === undefined) throw new Error('no confirm');
    click(confirm); await settle();
    expect([host.props?.conversationId, toasts.said.mock.lastCall?.[0]]).toEqual([shown, message]);
  });
  it('puts the open chat\'s ⋯ in the head, and none on a new chat (IMX-6.5)', async () => {
    const { container } = show(); await settle();
    expect(container.querySelector('button[aria-label="Chat actions"]')).not.toBeNull();
    dispatch(transactions.startNewChat, undefined); await settle();
    expect(container.querySelector('button[aria-label="Chat actions"]')).toBeNull();
  });

  it('puts no context chip in the head; the placeholder names the context', async () => {
    const home = show('/d1').container; await settle();
    const files = show('/d1/files').container; await settle();
    expect(home.querySelector('aside > header > span:not(.flex-1)')).toBeNull();
    expect(files.querySelector('aside > header > span:not(.flex-1)')).toBeNull();
  });
});

it('the header names the active conversation source rather than the open route drive', async () => {
  useSpendContextStore.getState().register('focused-other', { conversationId: 'c-other', driveId: 'd-other', isGlobal: false });
  const { container } = show('/d1'); await settle();
  const chip = container.querySelector('aside > header [data-testid="spend-source-chip"]');
  expect(chip).not.toBeNull();
  expect(sourceRead).toHaveBeenCalledWith('c-other', { driveId: 'd-other', isGlobal: false });
});

describe('model choice in the agent picker', () => {
  it.each([403, 404])('restores the Imago model picker when access to a selected agent is refused (%s)', async (status) => {
    dispatch(transactions.selectAgent, { id: 'private-agent', title: 'Private Agent' });
    const { container } = show('/d1', [], {
      [`GET ${chatPaths.conversations('private-agent', 0)}`]: () => Response.json({ error: 'Unavailable' }, { status }),
    });
    await settle();

    expect(host.props?.agentId).toBe('p-imago');
    expect(container.textContent).toContain('You no longer have access to Private Agent, so Imago is answering.');
    expect(container.querySelector('[data-model-selector]')).not.toBeNull();
  });

  it('keeps a selected agent on a transient error and hides the account model picker', async () => {
    dispatch(transactions.selectAgent, { id: 'existing-agent', title: 'Existing Agent' });
    const { container } = show('/d1', [], {
      [`GET ${chatPaths.conversations('existing-agent', 0)}`]: () => Response.json({ error: 'Try again' }, { status: 500 }),
    });
    await settle();

    expect(host.props?.agentId).toBe('existing-agent');
    expect(container.textContent).toContain('This chat could not load. Try again in a moment.');
    expect(container.querySelector('[data-model-selector]')).toBeNull();
  });

  it('shows the side-chat invitation until the agent picker returns to Imago', async () => {
    dispatch(transactions.selectAgent, { id: 'new-agent', title: 'New Agent' });
    const { container } = show('/d1/files/p1', [], {
      [`GET ${chatPaths.conversations('new-agent', 0)}`]: () => Response.json(conversationsPage([])),
    });
    await settle();

    const invitation = mount(<>{host.props?.aboveComposer}</>);
    expect(invitation.textContent).toContain('Side chat with New Agent');
    expect(container.querySelector('[data-model-selector]')).toBeNull();
    await act(async () => { radio(container, 'Imago').click(); });
    await settle();
    expect(container.querySelector('[data-model-selector]')).not.toBeNull();
  });

  it('keeps the Imago model picker hidden while a retained agent name is loading', async () => {
    useRetainedChatSelection.getState().select({
      sessionId: 'session', conversationId: 'thread', agentId: 'pending-agent', driveId: 'd1', isReadOnly: false,
    });
    const { container } = show();
    await settle();

    expect(summary(container)).toBe('Choose agent: Opening agent…');
    expect(container.querySelector('[data-model-selector]')).toBeNull();
  });
});

describe('the first conversation (ONB-2.2, ONB-2.6)', () => {
  const onboarding = (firstConversation: unknown): Record<string, FakeRoute> => ({
    'GET /api/onboarding': () => Response.json({ needsOnboarding: false, firstConversation }),
  });
  const shown = () => ({
    hello: host.props?.firstRun !== undefined, conversationId: host.props?.conversationId, starters: host.props?.starters?.length ?? 0, resolving: host.props?.resolving,
  });

  it.each([
    ['not started: the Hello screen, whatever else is in the history', { completed: false, conversationId: null }, [agentConversation('c1')],
      { hello: true, conversationId: null, starters: 0, resolving: false }],
    ['started: back to that conversation, not the latest one', { completed: false, conversationId: 'first' }, [agentConversation('c1')],
      { hello: false, conversationId: 'first', starters: 0, resolving: false }],
    ['looked around first, nothing said yet: two things to start with', { completed: true, conversationId: null }, [],
      { hello: false, conversationId: null, starters: 2, resolving: false }],
    ['finished: the latest conversation, as for anyone', { completed: true, conversationId: 'first' }, [agentConversation('c1')],
      { hello: false, conversationId: 'c1', starters: 0, resolving: false }],
    ['switched off: the chat as it was', null, [agentConversation('c1')],
      { hello: false, conversationId: 'c1', starters: 0, resolving: false }],
  ])('%s', async (_, first, conversations, expected) => {
    show('/d1', conversations, onboarding(first)); await settle();
    expect(shown()).toEqual(expected);
  });

  it('a read that fails leaves the chat as it was', async () => {
    show('/d1', [agentConversation('c1')], { 'GET /api/onboarding': () => new Response('no', { status: 500 }) }); await settle();
    expect(shown()).toEqual({ hello: false, conversationId: 'c1', starters: 0, resolving: false });
  });

  it('another agent’s chat is never the first conversation', async () => {
    dispatch(transactions.selectAgent, { id: 'a1', title: 'Launch Agent' });
    show('/d1', [], { ...onboarding({ completed: false, conversationId: 'first' }), [`GET ${chatPaths.conversations('a1', 0)}`]: () => Response.json(conversationsPage([agentConversation('k1')])) });
    await settle();
    expect(shown()).toEqual({ hello: false, conversationId: 'k1', starters: 0, resolving: false });
  });

  describe('an answer that is slow or never comes', () => {
    const late = () => {
      let answer = (_: unknown) => {};
      const body = new Promise<unknown>((resolve) => { answer = resolve; });
      return { answer: (first: unknown) => answer({ needsOnboarding: false, firstConversation: first }), route: { 'GET /api/onboarding': async () => Response.json(await body) } };
    };
    const waitOut = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, FIRST_RUN_WAIT + 100)); }); };

    it('holds an empty chat back for a moment only', async () => {
      show('/d1', [], late().route); await settle();
      expect(shown().resolving).toBe(true);
      await waitOut();
      expect(shown()).toEqual({ hello: false, conversationId: null, starters: 0, resolving: false });
    });

    it('still brings the Hello screen when it comes late to someone who has written nothing', async () => {
      const { answer, route } = late();
      show('/d1', [], route); await waitOut();
      answer({ completed: false, conversationId: null }); await settle();
      expect(shown().hello).toBe(true);
    });

    it('leaves the screen alone once they have begun to write in it', async () => {
      const { answer, route } = late();
      show('/d1', [], route); await waitOut();
      act(() => { dispatch(transactions.setChatDraft, 'Plan my'); });
      answer({ completed: false, conversationId: 'first' }); await settle();
      expect(shown()).toEqual({ hello: false, conversationId: null, starters: 0, resolving: false });
      expect(getUiState().resources.chatDraft).toBe('Plan my');
    });

    it('who invited them holds the chat back for a moment only, too', async () => {
      show('/d2', [], { ...onboarding({ completed: false, conversationId: null }), 'GET /api/onboarding/invitation?driveId=d2': () => new Promise<Response>(() => {}) });
      await settle();
      expect(shown().resolving).toBe(true);
      await waitOut();
      expect(shown()).toEqual({ hello: false, conversationId: null, starters: 0, resolving: false });
    });

    it('writing before it is known who invited them stays in the empty chat, whatever else is in the history', async () => {
      show('/d2', [agentConversation('c1')], { ...onboarding({ completed: false, conversationId: null }), 'GET /api/onboarding/invitation?driveId=d2': () => new Promise<Response>(() => {}) });
      await waitOut();
      expect(shown().conversationId).toBe(null);
      act(() => { dispatch(transactions.setChatDraft, 'P'); }); await settle();
      expect(shown()).toEqual({ hello: false, conversationId: null, starters: 0, resolving: false });
    });

    it('writing in an earlier conversation meanwhile stays in that one', async () => {
      const { answer, route } = late();
      show('/d1', [agentConversation('c1')], route); await waitOut();
      act(() => { dispatch(transactions.setChatDraft, 'P'); });
      answer({ completed: false, conversationId: null }); await settle();
      expect(shown().conversationId).toBe('c1');
    });

    const lateList = () => {
      let arrive = () => {};
      const ready = new Promise<void>((resolve) => { arrive = resolve; });
      return {
        arrive,
        route: { [`GET ${chatPaths.conversations('p-imago', 0)}`]: async () => { await ready; return Response.json(conversationsPage([agentConversation('c1')])); } },
      };
    };

    it('text quoted from a page while the chat list loads goes to the latest conversation', async () => {
      const list = lateList();
      show('/d1/files/p1', [], { ...late().route, ...list.route }); await waitOut();
      act(() => { dispatch(transactions.setChatDraft, '> A quote'); });
      list.arrive(); await settle();
      expect(shown()).toEqual({ hello: false, conversationId: 'c1', starters: 0, resolving: false });
      expect(getUiState().resources.chatDraft).toBe('> A quote');
    });

    it('writing in the empty chat of someone just invited stays there when their chat list comes later still', async () => {
      const list = lateList();
      show('/d2', [], {
        ...onboarding({ completed: false, conversationId: null }), ...list.route,
        'GET /api/onboarding/invitation?driveId=d2': () => new Promise<Response>(() => {}),
      });
      await waitOut();
      expect(shown().resolving).toBe(false);
      act(() => { dispatch(transactions.setChatDraft, 'P'); });
      list.arrive(); await settle();
      expect(shown()).toEqual({ hello: false, conversationId: null, starters: 0, resolving: false });
    });

    it('a draft that was there before does not count as writing', async () => {
      const { answer, route } = late();
      dispatch(transactions.setChatDraft, 'From before');
      show('/d1', [], route); await waitOut();
      answer({ completed: false, conversationId: null }); await settle();
      expect(shown().hello).toBe(true);
    });
  });
});
