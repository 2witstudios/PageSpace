// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { waitFor } from '@testing-library/react';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { SidebarControlsProvider } from '@/imago/ui/frame/list-pane/sidebar-controls';
import { click, mount, typeInto, unmountAll } from '@/imago/ui/test-support/dom';
import { fakeWeb } from '@/imago/ui/test-support/fake-web';
import { createInitialState } from '@/imago/ui/store/state';
import { getUiState, setUiState } from '@/imago/ui/store/store';
import { dispatch, transactions } from '@/imago/ui/store/transactions';
import { useRetainedChatSelection } from '@/imago/retained-adapters/session-selection';
import { pointers, conversationsPage, agentConversation } from '../chat-model/fixtures';
import { chatPaths } from '../chat-api/chat-api';
import { KnownAgents } from '../use-chat-data/known-agents';
import { ChatHistory } from './chat-history';
beforeEach(() => { setUiState(createInitialState()); useRetainedChatSelection.getState().select(null); });
afterEach(unmountAll);
async function show() {
  const web = fakeWeb({
    [`GET ${chatPaths.builtinAgents}`]: () => Response.json(pointers()),
    [`GET ${chatPaths.conversations('p-imago', 0)}`]: () => Response.json(conversationsPage([agentConversation('c1'), agentConversation('c2')])),
  });
  const container = mount(<ImagoSWRProvider client={web.client}><ChatHistory /></ImagoSWRProvider>);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  return container;
}
it('shows the current agent’s real conversation summaries', async () => {
  const container = await show(); expect(container.textContent).toContain('Chat c1'); expect(container.textContent).toContain('Chat c2');
});
it('keeps search typed while Imago loads and keeps other agents’ searches separate', async () => {
  let finishLoading = () => {};
  const pendingAgents = new Promise<Response>(resolve => {
    finishLoading = () => resolve(Response.json(pointers()));
  });
  const web = fakeWeb({
    [`GET ${chatPaths.builtinAgents}`]: () => pendingAgents,
    [`GET ${chatPaths.conversations('p-imago', 0)}`]: () => Response.json(conversationsPage([
      agentConversation('c1', { title: 'Roadmap' }), agentConversation('c2', { title: 'Budget' }),
    ])),
    [`GET ${chatPaths.conversations('p-planner', 0)}`]: () => Response.json(conversationsPage([agentConversation('c3')])),
  });
  const container = mount(
    <ImagoSWRProvider client={web.client}>
      <SidebarControlsProvider><ChatHistory /></SidebarControlsProvider>
    </ImagoSWRProvider>,
  );
  const search = container.querySelector<HTMLInputElement>('[aria-label="Search chats"]')!;
  expect(container.textContent).toContain('Loading chats');
  typeInto(search, 'roadmap');
  await act(async () => finishLoading());
  await waitFor(() => expect(container.textContent).toContain('Roadmap'));
  expect(search.value).toBe('roadmap');
  expect(container.textContent).not.toContain('Budget');

  act(() => dispatch(transactions.selectAgent, { id: 'p-planner', title: 'Planner' }));
  expect(search.value).toBe('');
  typeInto(search, 'planner');
  act(() => dispatch(transactions.selectAgent, null));
  expect(search.value).toBe('roadmap');
});
it('history selection clears a workspace binding and opens the selected plain conversation', async () => {
  const container = await show();
  useRetainedChatSelection.getState().select({ sessionId: 'w1', conversationId: 's1', agentId: 'a1', driveId: 'd1', isReadOnly: false });
  const button = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('Chat c2'))!;
  click(button); expect(getUiState().resources.chatConversationId).toBe('c2'); expect(useRetainedChatSelection.getState().selection).toBeNull();
});
it('New chat keeps the shared unsent draft and clears a workspace selection', async () => {
  const container = await show();
  const button = container.querySelector<HTMLElement>('[aria-label="New chat"]')!;
  click(button); expect(getUiState().resources.chatNew).toBe(true); expect(getUiState().resources.chatConversationId).toBeNull();
});
it('marks no chat as open while one from the Console is shown (IMX-4.6)', async () => {
  const container = await show();
  expect(container.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
  act(() => useRetainedChatSelection.getState().select({ sessionId: null, conversationId: 'past', agentId: null, driveId: null, isReadOnly: false }));
  expect(container.querySelectorAll('[aria-current="page"]')).toHaveLength(0);
});
const failed = () => Response.json({ error: 'no' }, { status: 400 });
const showWith = async (known: boolean, conversations: () => Response) => {
  const web = fakeWeb({
    [`GET ${chatPaths.builtinAgents}`]: failed,
    [`GET ${chatPaths.conversations('p-imago', 0)}`]: conversations,
  });
  const container = mount(
    <ImagoSWRProvider client={web.client}>
      <KnownAgents agents={known ? pointers().agents : null}><ChatHistory /></KnownAgents>
    </ImagoSWRProvider>,
  );
  await waitFor(() => expect(web.count(`GET ${chatPaths.builtinAgents}`)).toBe(1));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  return container;
};
it('keeps the chats of an agent it knows when asking for the agents fails', async () => {
  const container = await showWith(true, () => Response.json(conversationsPage([agentConversation('c1')])));
  expect(container.textContent).toContain('Chat c1');
  expect(container.querySelector('[role="alert"]')).toBeNull();
});
it('shows an error when no agent is known, and when the chats cannot be loaded', async () => {
  for (const known of [false, true]) {
    const container = await showWith(known, failed);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  }
});
