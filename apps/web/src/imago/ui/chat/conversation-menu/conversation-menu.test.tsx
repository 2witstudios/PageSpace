// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ObjectMenu } from '../../components/object-menu/object-menu';
import { createInitialState } from '../../store/state';
import { getUiState, setUiState } from '../../store/store';

const state = vi.hoisted(() => ({
  client: { apiFetch: vi.fn(async () => ({})) },
  revalidate: vi.fn(async () => undefined),
  dispatch: vi.fn(),
  select: vi.fn(),
  selection: null as { conversationId: string } | null,
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/imago/api/swr-provider', () => ({ useApiClient: () => state.client }));
vi.mock('sonner', () => ({ toast: state.toast }));
vi.mock('@/imago/retained-adapters/retained-provider', () => ({ RetainedSurface: ({ children }: { children: unknown }) => children }));
vi.mock('@/imago/retained-adapters/session-selection', () => ({ useRetainedChatSelection: { getState: () => ({ select: state.select, selection: state.selection }) } }));
vi.mock('../use-chat-data/use-chat-data', () => ({ useAgentConversations: () => ({ revalidate: state.revalidate }) }));
vi.mock('../../store/transactions', () => ({ dispatch: state.dispatch, transactions: { startNewChat: 'startNewChat' } }));

import { useConversationMenu } from './conversation-menu';

const chat = { id: 'c1', title: 'Launch plan' };

function Harness({ activeId = 'c2', agentId = 'imago' }: { readonly activeId?: string; readonly agentId?: string | null }) {
  const { menuFor, dialogs } = useConversationMenu({ agentId, activeId });
  return (
    <>
      <ObjectMenu label="Actions for Launch plan" groups={menuFor(chat)} />
      {dialogs}
    </>
  );
}

const choose = async (item: string, props: Parameters<typeof Harness>[0] = {}) => {
  const view = render(<Harness {...props} />);
  fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Launch plan' }), { key: 'Enter' });
  fireEvent.click(screen.getByRole('menuitem', { name: item }));
  return view;
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  state.selection = null;
  setUiState(createInitialState());
});

describe('useConversationMenu() (IMX-6.5)', () => {
  it('renames through the page-agent route and refreshes the history', async () => {
    await choose('Rename');
    const field = await screen.findByLabelText('Name');
    fireEvent.change(field, { target: { value: 'Q4 launch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    await waitFor(() =>
      expect(state.client.apiFetch).toHaveBeenCalledWith('/api/ai/page-agents/imago/conversations/c1', {
        method: 'PATCH',
        json: { title: 'Q4 launch' },
      }),
    );
    await waitFor(() => expect(state.revalidate).toHaveBeenCalled());
    expect(state.toast.success).toHaveBeenCalledWith('Chat renamed.');
  });

  it('asks before deleting, then deletes and refreshes, leaving another chat open', async () => {
    await choose('Delete');
    expect(await screen.findByRole('alertdialog', { name: 'Delete this chat?' })).toBeTruthy();
    expect(state.client.apiFetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() =>
      expect(state.client.apiFetch).toHaveBeenCalledWith('/api/ai/page-agents/imago/conversations/c1', { method: 'DELETE' }),
    );
    await waitFor(() => expect(state.revalidate).toHaveBeenCalled());
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it('opens a new chat after deleting the chat on screen', async () => {
    await choose('Delete', { activeId: 'c1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(state.dispatch).toHaveBeenCalledWith('startNewChat', undefined));
  });

  it('leaves alone a chat picked while the delete was still running', async () => {
    let answer = (_: object) => {};
    state.client.apiFetch.mockReturnValueOnce(new Promise<object>((resolve) => { answer = resolve; }));
    const view = await choose('Delete', { activeId: 'c1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    view.rerender(<Harness activeId="c3" />);
    answer({});
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Chat deleted.'));
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it('leaves alone a chat picked after its list was closed', async () => {
    let answer = (_: object) => {};
    state.client.apiFetch.mockReturnValueOnce(new Promise<object>((resolve) => { answer = resolve; }));
    const view = await choose('Delete', { activeId: 'c1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    view.unmount();
    const { resources } = getUiState();
    setUiState({ ...getUiState(), resources: { ...resources, chatConversationId: 'c3' } });
    answer({});
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Chat deleted.'));
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it('keeps a conversation from the Console on screen when the chat under it is deleted', async () => {
    state.selection = { conversationId: 'console-1' };
    await choose('Delete', { activeId: 'c1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(state.dispatch).toHaveBeenCalledWith('startNewChat', undefined));
    expect(state.select).not.toHaveBeenCalled();
  });

  it('takes a conversation from the Console off screen when it is the one deleted', async () => {
    state.selection = { conversationId: 'c1' };
    await choose('Delete');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(state.select).toHaveBeenCalledWith(null));
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it('offers nothing while no agent is chosen', () => {
    render(<Harness agentId={null} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Launch plan' }), { key: 'Enter' });
    expect(screen.queryByRole('menuitem')).toBeNull();
  });
});
