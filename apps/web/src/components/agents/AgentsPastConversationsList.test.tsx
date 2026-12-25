// @vitest-environment jsdom
/**
 * The Console pane's past conversations. A row with a session opens it; one without is claimed
 * into a new session; a claim the server refuses because a session already exists opens that one.
 */
import { describe, test, expect, afterEach, beforeEach, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SWRConfig } from 'swr';

const mockPush = vi.fn();
vi.mock('@/imago/retained-adapters/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/retained-adapters/navigation')>()),
  useRouter: () => ({ push: mockPush }),
}));

const mockFetchWithAuth = vi.hoisted(() => vi.fn());
const mockPost = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/auth-fetch')>();
  return {
    ...actual,
    fetchWithAuth: (...args: unknown[]) => mockFetchWithAuth(...args),
    post: (...args: unknown[]) => mockPost(...args),
  };
});

// Spies on the shared `/api/agent-workspaces**` invalidation only — `useSWR`
// and `SWRConfig` stay real so this component's own data fetching (via the
// isolated per-test Map provider below) is unaffected.
const mockMutate = vi.hoisted(() => vi.fn());
vi.mock('swr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('swr')>();
  return { ...actual, useSWRConfig: () => ({ ...actual.useSWRConfig(), mutate: mockMutate }) };
});

const mockToastError = vi.hoisted(() => vi.fn());
const mockToastInfo = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: mockToastError, info: mockToastInfo } }));

const mockImagoPageId = vi.hoisted(() => vi.fn<() => string | null>(() => null));
vi.mock('@/imago/ui/chat/use-chat-data/use-chat-data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/ui/chat/use-chat-data/use-chat-data')>()),
  useImagoPageId: mockImagoPageId,
}));

import AgentsPastConversationsList from './AgentsPastConversationsList';
import { useAgentSurfaceStore } from '@/stores/agents/useAgentSurfaceStore';
import { useRetainedChatSelection } from '@/imago/retained-adapters/session-selection';
import { ASSISTANT_DEFAULT_UNAVAILABLE } from '@pagespace/lib/drive-envs/env-contract';
import { getUiState, setUiState } from '@/imago/ui/store/store';
import { createInitialState } from '@/imago/ui/store/state';
import { dispatch, transactions } from '@/imago/ui/store/transactions';
import { ApiRequestError } from '@/lib/auth/auth-fetch';
import { isAgentWorkspacesKey } from '@/components/agents/panes/workspace-conversations';
import type { PastConversationDTO } from '@/lib/agent-workspaces/past-conversation-dto';

/**
 * The wire shape, imported — NOT re-declared here. A private `interface Row`
 * used to live in this file saying `sessionId`, and that is precisely how the
 * bug stayed invisible: these tests fed the component rows shaped like the
 * client's wrong belief, so they agreed with it. Fixtures now come from the
 * one declaration the server is derived from as well
 * (`past-conversation-dto.ts`), so a rename breaks this file too.
 */
type Row = PastConversationDTO;

/** A real cuid2 — `claimConflictWorkspaceId` refuses anything that is not one. */
const OWNER_WORKSPACE_ID = 'nshgif165q8ehrnjgx9jvqxc';

const PAGE_ROW: Row = {
  conversationId: 'conv-page',
  title: 'Page chat',
  type: 'page' as const,
  agentPageId: 'agent-1',
  pageTitle: 'Researcher',
  lastMessageAt: '2026-07-28T00:00:00.000Z',
  createdAt: '2026-07-28T00:00:00.000Z',
  workspaceId: null,
  sessionName: null,
  sessionEndedAt: null,
  driveId: 'drive-1',
};

const GLOBAL_ROW: Row = {
  conversationId: 'conv-global',
  title: null,
  type: 'global' as const,
  agentPageId: null,
  pageTitle: null,
  lastMessageAt: '2026-07-28T00:00:00.000Z',
  createdAt: '2026-07-28T00:00:00.000Z',
  workspaceId: null,
  sessionName: null,
  sessionEndedAt: null,
  driveId: null,
};

const BOUND_ROW: Row = {
  conversationId: 'conv-bound',
  title: 'Live chat',
  type: 'page' as const,
  agentPageId: 'agent-1',
  pageTitle: 'Researcher',
  lastMessageAt: '2026-07-28T00:00:00.000Z',
  createdAt: '2026-07-28T00:00:00.000Z',
  workspaceId: 'ses-1',
  sessionName: 'Worker',
  sessionEndedAt: null,
  driveId: 'drive-1',
};

function conversationsResponse(rows: Row[]) {
  return { ok: true, json: async () => ({ conversations: rows, pagination: { hasMore: false, nextCursor: null, limit: 20 } }) };
}

// Isolated SWR cache per render — this component's cache key never changes
// across these tests (no driveId, no cursor), so sharing SWR's default
// module-level cache would let a later test's render start from an EARLIER
// test's stale, deduped data.
function renderList(driveId?: string) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <AgentsPastConversationsList driveId={driveId} />
    </SWRConfig>,
  );
}

afterEach(cleanup);

beforeEach(() => {
  useRetainedChatSelection.getState().select(null);
  setUiState(createInitialState());
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
  mockImagoPageId.mockReturnValue(null);
  useAgentSurfaceStore.setState({
    driveId: null,
    consolePath: null,
    selectedSessionId: null,
    selectedConversationId: null,
    selectedAgentId: null,
  });
});

describe('AgentsPastConversationsList', () => {
  test('a workspace-bound row selects it directly — no claim, no navigation', async () => {
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([BOUND_ROW]));
    renderList();
    const user = userEvent.setup();

    await user.click(await screen.findByText('Live chat'));

    expect(mockPost).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
    expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-1');
    expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-bound');
    expect(useAgentSurfaceStore.getState().selectedAgentId).toBe('agent-1');
  });

  test('a 409 naming the owning workspace opens THAT workspace — it never leaves the surface', async () => {
    // The race this exists for: another tab (or a claim that landed between
    // this listing's fetch and the click) already claimed the conversation,
    // so the row is stale and the claim is refused. The refusal names the
    // winner, and "already belongs to a session" is the answer, not a dead
    // end — before this, it fell through to `navigateFallback` and pushed the
    // user to /dashboard.
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([PAGE_ROW]));
    mockPost.mockRejectedValue(
      new ApiRequestError('That conversation already belongs to a session', 409, {
        error: 'That conversation already belongs to a session',
        // A real cuid2 — the client validates the shape, so `ses-owner` would
        // be refused as an id no `agentWorkspaces.id` could hold.
        workspaceId: OWNER_WORKSPACE_ID,
      }),
    );
    renderList();
    const user = userEvent.setup();

    await user.click(await screen.findByText('Page chat'));

    await waitFor(() => expect(useAgentSurfaceStore.getState().selectedSessionId).toBe(OWNER_WORKSPACE_ID));
    expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-page');
    expect(useAgentSurfaceStore.getState().selectedAgentId).toBe('agent-1');
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
    // The winning workspace was minted by another tab, so this tab's shared
    // listing has never seen it — the panes render off that listing, so it
    // must be revalidated or the selection points at nothing until the 20s
    // poll happens to fire.
    expect(mockMutate).toHaveBeenCalledWith(isAgentWorkspacesKey);
  });

  test('a 409 naming an UNOPENABLE workspace falls back — the server withheld the id', async () => {
    // The server omits `workspaceId` when the caller cannot open that
    // workspace (it can hold a conversation you own inside a drive session you
    // have since lost membership of). Nothing to select into, so the
    // pre-existing degrade is right — and the client must not invent one.
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([PAGE_ROW]));
    mockPost.mockRejectedValue(
      new ApiRequestError('That conversation already belongs to a session', 409, {
        error: 'That conversation already belongs to a session',
      }),
    );
    renderList();
    const user = userEvent.setup();

    await user.click(await screen.findByText('Page chat'));

    await waitFor(() =>
      expect(mockPush).toHaveBeenCalledWith('/dashboard/drive-1/agent-1?conversationId=conv-page'),
    );
    expect(useAgentSurfaceStore.getState().selectedSessionId).toBeNull();
    expect(mockMutate).not.toHaveBeenCalled();
  });

  test('a 409 that names no workspace still falls back — nothing to open', async () => {
    // The route's other 409: a `type: 'client'` conversation, refused because
    // no in-app viewer can host it. There is no workspace to select into, so
    // the pre-existing degrade is still the right answer.
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([PAGE_ROW]));
    mockPost.mockRejectedValue(
      new ApiRequestError('That conversation is not available', 409, { error: 'That conversation is not available' }),
    );
    renderList();
    const user = userEvent.setup();

    await user.click(await screen.findByText('Page chat'));

    await waitFor(() =>
      expect(mockPush).toHaveBeenCalledWith('/dashboard/drive-1/agent-1?conversationId=conv-page'),
    );
    expect(useAgentSurfaceStore.getState().selectedSessionId).toBeNull();
  });

  test('an unbound page row claims into a freshly spawned session and selects it', async () => {
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([PAGE_ROW]));
    mockPost.mockResolvedValue({ session: { workspaceId: 'ses-new', sessionId: 'ses-new' }, conversationId: 'conv-page' });
    renderList();
    const user = userEvent.setup();

    await user.click(await screen.findByText('Page chat'));

    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
        firstThing: 'claim',
        conversationId: 'conv-page',
        driveId: 'drive-1',
      }),
    );
    await waitFor(() => expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-new'));
    expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-page');
    expect(useAgentSurfaceStore.getState().selectedAgentId).toBe('agent-1');
    expect(mockPush).not.toHaveBeenCalled();
  });

  test('a successful claim invalidates the shared sessions cache so the sidebar picks it up', async () => {
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([PAGE_ROW]));
    mockPost.mockResolvedValue({ session: { workspaceId: 'ses-new', sessionId: 'ses-new' }, conversationId: 'conv-page' });
    renderList();
    const user = userEvent.setup();

    await user.click(await screen.findByText('Page chat'));

    await waitFor(() => expect(mockMutate).toHaveBeenCalledWith(isAgentWorkspacesKey));
  });

  test('a failed claim does NOT invalidate the shared sessions cache', async () => {
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([PAGE_ROW]));
    mockPost.mockRejectedValue(new ApiRequestError('Forbidden', 403));
    renderList();
    const user = userEvent.setup();

    await user.click(await screen.findByText('Page chat'));

    await waitFor(() => expect(mockPush).toHaveBeenCalled());
    expect(mockMutate).not.toHaveBeenCalled();
  });

  test('an unbound global row claims with the surface\'s own (absent) drive scope', async () => {
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([GLOBAL_ROW]));
    mockPost.mockResolvedValue({ session: { workspaceId: 'ses-new', sessionId: 'ses-new' }, conversationId: 'conv-global' });
    renderList();
    const user = userEvent.setup();

    await user.click(await screen.findByText('Imago chat'));

    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
        firstThing: 'claim',
        conversationId: 'conv-global',
        driveId: undefined,
      }),
    );
    await waitFor(() => expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-new'));
  });

  test('a capability-kind claim failure (403) degrades SILENTLY to the old page navigation — no toast', async () => {
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([PAGE_ROW]));
    mockPost.mockRejectedValue(new ApiRequestError('Forbidden', 403));
    renderList();
    const user = userEvent.setup();

    await user.click(await screen.findByText('Page chat'));

    await waitFor(() =>
      expect(mockPush).toHaveBeenCalledWith(
        '/dashboard/drive-1/agent-1?conversationId=conv-page',
      ),
    );
    expect(mockToastError).not.toHaveBeenCalled();
    expect(useAgentSurfaceStore.getState().selectedSessionId).toBeNull();
  });

  test('an Imago row no session can hold opens in Imago’s chat', async () => {
    // 409 with no session named: it sits in a session of a drive the viewer has left.
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([GLOBAL_ROW]));
    mockPost.mockRejectedValue(new ApiRequestError('That conversation already belongs to a session', 409));
    renderList();

    await userEvent.setup().click(await screen.findByText('Imago chat'));

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/dashboard'));
    expect(useRetainedChatSelection.getState().selection).toMatchObject({ conversationId: 'conv-global', agentId: null, sessionId: null });
    expect(mockToastError).not.toHaveBeenCalled();
  });

  test('a chat on the own Imago page reads and opens as any other Imago chat', async () => {
    mockImagoPageId.mockReturnValue('imago-page');
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([
      { ...PAGE_ROW, title: null, agentPageId: 'imago-page', pageTitle: 'My helper', driveId: 'home' },
    ]));
    mockPost.mockRejectedValue(new ApiRequestError('Too many sessions', 429));
    renderList();

    const row = await screen.findByText('Imago chat');
    expect(screen.queryByText(/My helper/)).toBeNull();
    await userEvent.setup().click(row);

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/dashboard'));
    expect(useRetainedChatSelection.getState().selection).toMatchObject({ conversationId: 'conv-page', agentId: 'imago-page', sessionId: null });
  });

  test('a claim that lands after the viewer has left does not pull them back', async () => {
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([GLOBAL_ROW]));
    let land!: (value: unknown) => void;
    mockPost.mockReturnValue(new Promise((resolve) => (land = resolve)));
    const list = renderList();
    await userEvent.setup().click(await screen.findByText('Imago chat'));
    list.unmount();
    land({ session: { workspaceId: 'ses-new' }, conversationId: 'conv-global' });

    await waitFor(() => expect(mockMutate).toHaveBeenCalledWith(isAgentWorkspacesKey));
    expect(useAgentSurfaceStore.getState().selectedSessionId).toBeNull();
  });

  test('an Imago row opens on the thread, with the drawer closed, over the chat already there', async () => {
    dispatch(transactions.toggleChatHistory, undefined);
    dispatch(transactions.openPhoneDrawer, undefined);
    expect(getUiState().resources).toMatchObject({ chatView: 'history', phoneDrawerOpen: true });
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([GLOBAL_ROW]));
    mockPost.mockRejectedValue(new ApiRequestError('That conversation already belongs to a session', 409));
    renderList();
    await userEvent.setup().click(await screen.findByText('Imago chat'));

    await waitFor(() => expect(getUiState().resources).toMatchObject({ chatView: 'thread', phoneDrawerOpen: false }));
  });

  test.each([
    [null, '/home/agents', '/home/agents?workspace=ses-home&c=conv-global&scope=all'],
    ['drive-1', '/drive-1/agents', '/drive-1/agents?workspace=ses-home&c=conv-global'],
  ])('Use Home for this session, asked after leaving the Console (drive %s), goes back to it', async (driveId, consolePath, address) => {
    useAgentSurfaceStore.setState({ driveId, consolePath });
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([GLOBAL_ROW]));
    mockPost.mockRejectedValueOnce(new ApiRequestError('Down', 503, { reason: ASSISTANT_DEFAULT_UNAVAILABLE }));
    const list = renderList(driveId ?? undefined);
    await userEvent.setup().click(await screen.findByText('Imago chat'));
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    list.unmount();
    useAgentSurfaceStore.setState({ consolePath: null });

    mockPost.mockResolvedValue({ session: { workspaceId: 'ses-home' }, conversationId: 'conv-global' });
    mockToastError.mock.calls[0][1].action.onClick();

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith(address));
    expect(useAgentSurfaceStore.getState().selectedSessionId).toBeNull();
  });

  test('Use Home for this session, then leaving before it opens, stays where the viewer went', async () => {
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([GLOBAL_ROW]));
    mockPost.mockRejectedValueOnce(new ApiRequestError('Down', 503, { reason: ASSISTANT_DEFAULT_UNAVAILABLE }));
    renderList();
    await userEvent.setup().click(await screen.findByText('Imago chat'));
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    cleanup();
    let land!: (value: unknown) => void;
    mockPost.mockReturnValue(new Promise((resolve) => (land = resolve)));
    mockToastError.mock.calls[0][1].action.onClick();
    window.history.pushState({}, '', '/imago/drive-1/files');
    land({ session: { workspaceId: 'ses-home' }, conversationId: 'conv-global' });

    await waitFor(() => expect(mockMutate).toHaveBeenCalledWith(isAgentWorkspacesKey));
    expect(mockPush).not.toHaveBeenCalled();
    expect(useAgentSurfaceStore.getState().selectedSessionId).toBeNull();
  });

  test('closing the phone drawer while a row opens leaves the viewer where they are', async () => {
    dispatch(transactions.openPhoneDrawer, undefined);
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([GLOBAL_ROW]));
    let land!: (value: unknown) => void;
    mockPost.mockReturnValue(new Promise((resolve) => (land = resolve)));
    renderList();
    await userEvent.setup().click(await screen.findByText('Imago chat'));
    dispatch(transactions.closePhoneDrawer, undefined);
    land({ session: { workspaceId: 'ses-new' }, conversationId: 'conv-global' });

    await waitFor(() => expect(mockMutate).toHaveBeenCalledWith(isAgentWorkspacesKey));
    expect(useAgentSurfaceStore.getState().selectedSessionId).toBeNull();
  });

  test('a conversation deleted since the list loaded says so and reads the list again', async () => {
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([GLOBAL_ROW]));
    mockPost.mockRejectedValue(new ApiRequestError('Conversation not found', 404));
    renderList();
    await userEvent.setup().click(await screen.findByText('Imago chat'));

    await waitFor(() => expect(mockToastInfo).toHaveBeenCalled());
    await waitFor(() => expect(mockFetchWithAuth).toHaveBeenCalledTimes(2));
    expect(mockPush).not.toHaveBeenCalled();
  });

  test('a quota refusal of a page row says why and opens its page', async () => {
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([PAGE_ROW]));
    mockPost.mockRejectedValue(new ApiRequestError('Out of sessions', 429));
    renderList();

    await userEvent.setup().click(await screen.findByText('Page chat'));

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/dashboard/drive-1/agent-1?conversationId=conv-page'));
    expect(mockToastError).toHaveBeenCalledWith(expect.any(String), { description: 'Out of sessions' });
  });

  test('a drive asks for its own conversations and the Imago ones; every drive asks for all', async () => {
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([GLOBAL_ROW]));
    renderList('drive-1');
    renderList();
    await waitFor(() => expect(mockFetchWithAuth).toHaveBeenCalledTimes(2));
    expect(mockFetchWithAuth.mock.calls.map(([url]) => url)).toEqual([
      '/api/agent-workspaces/conversations?driveId=drive-1&includeAssistant=1&limit=20',
      '/api/agent-workspaces/conversations?limit=20',
    ]);
  });

  test('no history shows nothing; a failed read says so and can be asked again', async () => {
    mockFetchWithAuth.mockResolvedValueOnce(conversationsResponse([]));
    const empty = renderList();
    await waitFor(() => expect(empty.container.innerHTML).toBe(''));
    empty.unmount();

    mockFetchWithAuth.mockResolvedValueOnce({ ok: false, status: 500 }).mockResolvedValue(conversationsResponse([PAGE_ROW]));
    renderList();
    await userEvent.setup().click(await screen.findByText('Try again'));
    expect(await screen.findByText('Page chat')).toBeTruthy();
  });

  test('a second click while a claim is pending is ignored — no double-spawn', async () => {
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([PAGE_ROW]));
    let resolveClaim!: (value: unknown) => void;
    mockPost.mockReturnValue(new Promise((resolve) => (resolveClaim = resolve)));
    renderList();
    const user = userEvent.setup();

    const row = await screen.findByText('Page chat');
    await user.click(row);
    await user.click(row);
    await user.click(row);

    expect(mockPost).toHaveBeenCalledTimes(1);
    resolveClaim({ session: { workspaceId: 'ses-new', sessionId: 'ses-new' }, conversationId: 'conv-page' });
    await waitFor(() => expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-new'));
  });
});

describe('AgentsPastConversationsList — paging and rows nothing here can open', () => {
  const pageOf = (label: string, nextCursor: string | null) => ({
    ok: true,
    json: async () => ({
      conversations: [{ ...PAGE_ROW, conversationId: `conv-${label}`, title: label }],
      pagination: { hasMore: nextCursor !== null, nextCursor, limit: 20 },
    }),
  });
  const cursorOf = (url: string) => new URL(url, 'http://localhost').searchParams.get('cursor');

  test('a failed Older fetch does not strand the viewer: the last loaded page and Newer stay usable', async () => {
    mockFetchWithAuth.mockImplementation(async (url: string) =>
      cursorOf(url) ? { ok: false, status: 500, json: async () => ({ error: 'boom' }) } : pageOf('Page 1 chat', 'c1'));
    renderList();
    await screen.findByText('Page 1 chat');
    await userEvent.click(screen.getByRole('button', { name: /Older/ }));

    expect(await screen.findByText(/Couldn't load this page/)).toBeDefined();
    expect(screen.getByText('Page 1 chat')).toBeDefined();
    await userEvent.click(screen.getByRole('button', { name: /Newer/ }));
    await waitFor(() => expect(screen.queryByText(/Couldn't load this page/)).toBeNull());
    expect(screen.getByText('Page 1 chat')).toBeDefined();
  });

  test('Older is disabled while a page is being read: a fast double click cannot skip one', async () => {
    let answer: (value: unknown) => void = () => {};
    mockFetchWithAuth.mockImplementation((url: string) =>
      cursorOf(url) ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve(pageOf('Page 1 chat', 'c1')));
    renderList();
    await screen.findByText('Page 1 chat');
    const older = screen.getByRole<HTMLButtonElement>('button', { name: /Older/ });
    await userEvent.click(older);
    expect(older.disabled).toBe(true);
    await userEvent.click(older);

    answer(pageOf('Page 2 chat', null));
    expect(await screen.findByText('Page 2 chat')).toBeDefined();
    expect(mockFetchWithAuth.mock.calls.filter(([url]) => cursorOf(String(url)))).toHaveLength(1);
  });

  test('an API-managed conversation says it cannot be opened, and selects nothing', async () => {
    mockFetchWithAuth.mockResolvedValue(conversationsResponse([{ ...PAGE_ROW, title: 'My API thread', type: 'client', agentPageId: null }]));
    renderList();
    await userEvent.click(await screen.findByText('My API thread'));
    expect(mockToastInfo).toHaveBeenCalledTimes(1);
    expect(mockPost).not.toHaveBeenCalled();
    expect(useAgentSurfaceStore.getState().selectedSessionId).toBeNull();
  });
});
