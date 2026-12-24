// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { it } from 'vitest';
/**
 * The console shell.
 *
 * Two structural properties and one rendering contract:
 *
 * - It hydrates its selection from the URL on mount (deep link, refresh),
 *   reactively on any Next-router-driven change to the query string on this
 *   SAME route (`useSearchParams()` — e.g. reactivating a different tab that
 *   also points here), and on `popstate` (Back/Forward, including one
 *   restoring a raw `history.pushState` entry Next's router never saw).
 *   Together those are what let selection live in the query string instead of
 *   the route, which is what lets this component stay mounted through every
 *   click.
 * - The centre is the SESSION's pane grid, keyed by the session id — switching
 *   sessions swaps the grid; nothing else about the shell changes.
 */
import { useRef } from 'react';
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';

// The global setup mock's `useSearchParams` is a static empty stub — fine for
// most tests, but this surface now reads it reactively (see AgentsSurface.tsx),
// and these tests drive scenarios entirely through `window.history.replaceState`.
// Override it here to read the CURRENT location, same shape as the real hook.
vi.mock('@/imago/retained-adapters/navigation', async (original) => ({
  ...(await original<object>()),
  useRouter: vi.fn(() => ({ push: vi.fn(), replace: vi.fn() })),
  usePathname: vi.fn(() => window.location.pathname),
  useSearchParams: vi.fn(() => new URLSearchParams(window.location.search)),
}));

vi.mock('@/imago/retained/components/agents/panes/AgentPanes', () => ({
  default: function MockAgentPanes({
    sessionId,
    driveId,
    initialConversation,
    onConversationClosed,
  }: {
    sessionId: string;
    driveId: string | null;
    initialConversation: { conversationId: string; agentPageId: string | null } | null;
    onConversationClosed?: (event: { conversationId: string; next: string | null; nextAgentPageId: string | null }) => void;
  }) {
    // Captured ONCE, on this component's first render — models the closure a
    // real in-flight `closeConversationListing` call would hold, unaffected
    // by whatever `onConversationClosed` the surface passes down on a LATER
    // render (e.g. after the user picks a different conversation while the
    // close DELETE is still pending).
    const staleOnConversationClosed = useRef(onConversationClosed).current;
    return (
      <div data-testid="agent-panes" data-drive-id={driveId ?? 'none'}>
        {sessionId}/
        {initialConversation
          ? `${initialConversation.conversationId}/${initialConversation.agentPageId ?? 'no-agent'}`
          : 'no-conversation'}
        <button
          type="button"
          data-testid="fire-conversation-closed-rebind"
          onClick={() =>
            onConversationClosed?.({
              conversationId: initialConversation?.conversationId ?? 'conv-none',
              next: 'conv-next',
              nextAgentPageId: 'agent-next',
            })
          }
        />
        <button
          type="button"
          data-testid="fire-conversation-closed-no-rebind"
          onClick={() =>
            onConversationClosed?.({ conversationId: initialConversation?.conversationId ?? 'conv-none', next: null, nextAgentPageId: null })
          }
        />
        <button
          type="button"
          data-testid="fire-conversation-closed-unrelated"
          onClick={() => onConversationClosed?.({ conversationId: 'conv-other', next: 'conv-next', nextAgentPageId: 'agent-next' })}
        />
        <button
          type="button"
          data-testid="fire-conversation-closed-stale"
          onClick={() =>
            staleOnConversationClosed?.({ conversationId: 'conv-1', next: 'conv-next', nextAgentPageId: 'agent-next' })
          }
        />
      </div>
    );
  },
}));

const mockFetchWithAuth = vi.hoisted(() => vi.fn());
const mockFetchJSON = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', async (importOriginal) => {
  // Partial: the dev-preview pane mounted beside the console needs the REAL
  // `ApiRequestError` class for its `instanceof` check, and reads its status
  // through `fetchJSON`.
  const actual = await importOriginal<typeof import('@/lib/auth/auth-fetch')>();
  return { ...actual, fetchWithAuth: (...args: unknown[]) => mockFetchWithAuth(...args), fetchJSON: (...args: unknown[]) => mockFetchJSON(...args) };
});

const mockLoadConversation = vi.hoisted(() => vi.fn());
vi.mock('@/imago/retained/contexts/GlobalChatContext', () => ({
  useGlobalChatConversation: () => ({ loadConversation: mockLoadConversation }),
}));

const mockToastInfo = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { info: mockToastInfo, error: vi.fn() } }));

import AgentsSurface from '@/imago/retained/components/agents/AgentsSurface';
import { useAgentSurfaceStore } from '@/imago/retained/stores/agents/useAgentSurfaceStore';
import {
  useAgentWorkspaceStore,
  __resetWorkspaceQueuesForTests,
} from '@/imago/retained/stores/agent-workspace/useAgentWorkspaceStore';
import type { WorkspaceNode } from '@pagespace/lib/agent-workspaces/workspace-node';
import type { WorkspaceNodeTarget } from '@pagespace/lib/agent-workspaces/workspace-node-wire';

/** Empty by default — the "no history yet" case is the common one across these tests; individual tests override with `mockFetchWithAuth.mockImplementation`. */
const EMPTY_CONVERSATIONS = { conversations: [], pagination: { hasMore: false, nextCursor: null, limit: 20 } };

beforeEach(() => {
  // Two different endpoints share this mock — route by URL rather than one
  // blanket response, since a session-fetch shape and a conversations-list
  // shape are never interchangeable.
  mockFetchWithAuth.mockImplementation(async (url: string) => {
    if (url.includes('/api/agent-workspaces/conversations')) {
      return { ok: true, json: async () => EMPTY_CONVERSATIONS };
    }
    // A selected session exists by default — the tests that care about a GONE
    // session (finding 6's GC) set their own `{ session: null }` response.
    return { ok: true, json: async () => ({ session: { driveId: null } }) };
  });
  window.history.replaceState({}, '', '/dashboard/agents');
  useAgentSurfaceStore.setState({
    driveId: null,
    selectedSessionId: null,
    selectedConversationId: null,
    selectedAgentId: null,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Seat a workspace's TREE the way the listing does. There is no client-side
 * grid seed any more — a workspace's root is minted server-side by whatever
 * write first needs one — so a fixture states the tree it wants directly.
 */
const rootOf = (workspaceId: string): WorkspaceNode => ({
  nodeType: 'root',
  id: workspaceId,
  parentId: null,
  position: 0,
  axis: 'row',
});
const chatNode = (
  id: string,
  parentId: string,
  position: number,
  conversationId: string,
): WorkspaceNode => ({
  nodeType: 'pane',
  id,
  parentId,
  position,
  target: { kind: 'chat', id: conversationId },
});
const seatTree = (workspaceId: string, nodes: WorkspaceNode[], targets: WorkspaceNodeTarget[] = []) =>
  useAgentWorkspaceStore.getState().hydrateFromServer(workspaceId, { rev: 1, nodes, targets });

describe('AgentsSurface', () => {
  test('hydrates the selection from a deep link on mount', () => {
    window.history.replaceState({}, '', '/dashboard/agents?workspace=ses-1&c=conv-1&agent=agent-1');

    render(<AgentsSurface />);

    expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-1');
    expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-1');
    expect(useAgentSurfaceStore.getState().selectedAgentId).toBe('agent-1');
  });

  test('records the drive it is mounted under, so selections stay in this surface', () => {
    render(<AgentsSurface driveId="drive-1" />);
    expect(useAgentSurfaceStore.getState().driveId).toBe('drive-1');
  });

  test('the global surface has no drive scope', () => {
    useAgentSurfaceStore.setState({ driveId: 'stale-drive' });
    render(<AgentsSurface />);
    expect(useAgentSurfaceStore.getState().driveId).toBeNull();
  });

  test('re-hydrates on Back — the browser restores the URL, the store follows it', () => {
    render(<AgentsSurface />);

    act(() => {
      window.history.replaceState({}, '', '/dashboard/agents?workspace=ses-2&c=conv-2');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-2');
    expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-2');
  });

  test('re-hydrates on a same-route query change with no popstate and no remount (caught in review, P2)', () => {
    // What reactivating a DIFFERENT tab that also points at this pathname does:
    // `router.push` changes only the query string, so nothing here remounts and
    // no popstate fires — only `useSearchParams()` changing. Before this fix the
    // panes kept showing whichever tab's selection was hydrated last.
    window.history.replaceState({}, '', '/dashboard/agents?workspace=ses-1&c=conv-1&agent=agent-1');
    const { rerender } = render(<AgentsSurface />);
    expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-1');

    act(() => {
      window.history.replaceState({}, '', '/dashboard/agents?workspace=ses-2&c=conv-2&agent=agent-2');
    });
    rerender(<AgentsSurface />);

    expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-2');
    expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-2');
    expect(useAgentSurfaceStore.getState().selectedAgentId).toBe('agent-2');
  });

  test('stops listening for popstate once unmounted', () => {
    const { unmount } = render(<AgentsSurface />);
    unmount();

    act(() => {
      window.history.replaceState({}, '', '/dashboard/agents?workspace=ses-3');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    expect(useAgentSurfaceStore.getState().selectedSessionId).toBeNull();
  });

  test('shows no grid when nothing is open', () => {
    render(<AgentsSurface />);
    expect(screen.queryByTestId('agent-panes')).toBeNull();
  });

  test('a session with no conversation still mounts the grid, with nothing to seed', () => {
    // A session can be page- or terminal-only now: the sidebar's page rows
    // select a session WITHOUT naming a conversation (there is none to
    // name), and a hand-trimmed deep link does the same. The grid mounts
    // and renders whatever the store/hydration holds; a null
    // `initialConversation` seeds nothing.
    window.history.replaceState({}, '', '/dashboard/agents?workspace=ses-1');
    render(<AgentsSurface />);
    expect(screen.getByTestId('agent-panes')).toHaveTextContent('ses-1/no-conversation');
  });

  test('renders the pane grid, keyed by the session, once a conversation is selected', () => {
    window.history.replaceState({}, '', '/dashboard/agents?workspace=ses-1&c=conv-1&agent=agent-1');
    render(<AgentsSurface />);
    expect(screen.getByTestId('agent-panes')).toHaveTextContent('ses-1/conv-1/agent-1');
  });

  test('a conversation with no agent still renders the grid', () => {
    // Global-assistant conversations have no agent page; the grid (not this
    // shell) owns what that pane shows.
    window.history.replaceState({}, '', '/dashboard/agents?workspace=ses-1&c=conv-1');
    render(<AgentsSurface />);
    expect(screen.getByTestId('agent-panes')).toHaveTextContent('ses-1/conv-1/no-agent');
  });
});

describe('the way out of a session', () => {

  it('clearing the selection (the Console’s All conversations) drops the grid, without ending the session', async () => {
    // Clearing the selection does NOTHING else: no DELETE, no forgotten grid.
    mockFetchWithAuth.mockImplementation(async (url: string) => {
      if (url.includes('/api/agent-workspaces/conversations')) {
        return { ok: true, json: async () => EMPTY_CONVERSATIONS };
      }
      return { ok: true, json: async () => ({ session: { driveId: null, name: 'My Session' } }) };
    });
    seatTree('ses-back', [rootOf('ses-back'), chatNode('n1', 'ses-back', 0, 'conv-1')]);
    window.history.replaceState({}, '', '/dashboard/agents?workspace=ses-back&c=conv-1&agent=agent-1');

    render(<AgentsSurface />);
    await waitFor(() => expect(screen.getByTestId('agent-panes')).toBeInTheDocument());

    act(() => useAgentSurfaceStore.getState().selectSession(null));

    expect(useAgentSurfaceStore.getState().selectedSessionId).toBeNull();
    expect(screen.queryByTestId('agent-panes')).toBeNull();
    // The session is still there — this is a change of view, not of the world.
    expect(useAgentWorkspaceStore.getState().workspaces['ses-back']).toBeDefined();
    expect(
      mockFetchWithAuth.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE'),
    ).toBe(false);
    // And the URL it mirrors to no longer names the session, so a refresh
    // lands on the list too.
    expect(new URLSearchParams(window.location.search).has('workspace')).toBe(false);
  });
});

describe('GC when the server says the session is gone (issue #2263, finding 6)', () => {
  beforeEach(() => {
    __resetWorkspaceQueuesForTests();
  });

  it('forgets the persisted grid and clears the selection', async () => {
    mockFetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ session: null }) });
    seatTree('ses-gone', [rootOf('ses-gone'), chatNode('n1', 'ses-gone', 0, 'conv-1')]);
    window.history.replaceState({}, '', '/dashboard/agents?workspace=ses-gone&c=conv-1&agent=agent-1');

    render(<AgentsSurface />);

    await waitFor(() => expect(useAgentSurfaceStore.getState().selectedSessionId).toBeNull());
    expect(useAgentWorkspaceStore.getState().workspaces['ses-gone']).toBeUndefined();
  });

  it('a session the server confirms exists is left untouched', async () => {
    mockFetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ session: { driveId: null } }) });
    seatTree('ses-live', [rootOf('ses-live'), chatNode('n1', 'ses-live', 0, 'conv-1')]);
    window.history.replaceState({}, '', '/dashboard/agents?workspace=ses-live&c=conv-1&agent=agent-1');

    render(<AgentsSurface />);

    await waitFor(() => expect(screen.getByTestId('agent-panes')).toBeInTheDocument());
    expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-live');
    expect(useAgentWorkspaceStore.getState().workspaces['ses-live']).toBeDefined();
  });
});

describe('the grid gets the SESSION\'s drive, not the surface\'s (review M5)', () => {
  it('in global mode, a drive session\'s picker still knows its drive', async () => {
    mockFetchWithAuth.mockResolvedValue({
      ok: true,
      json: async () => ({ session: { driveId: 'drive-7' } }),
    });
    // A session id no earlier test fetched — SWR's cache is module-global and
    // this key's first answer would otherwise win for 30s.
    window.history.replaceState({}, '', '/dashboard/agents?workspace=ses-m5&c=conv-1&agent=agent-1');
    render(<AgentsSurface />);

    await waitFor(() =>
      expect(screen.getByTestId('agent-panes')).toHaveAttribute('data-drive-id', 'drive-7'),
    );
    expect(mockFetchWithAuth).toHaveBeenCalledWith('/api/agent-workspaces/ses-m5');
  });

  it('does not mount the grid as global while the session record is still unresolved', async () => {
    // On the global route, `storeDriveId` is null — the same value a
    // CONFIRMED global session's driveId legitimately has. `AgentPanes`
    // treats `driveId === null` as "show every accessible agent", so
    // mounting it with that fallback DURING the loading window would offer
    // a drive session's picker agents it doesn't actually have, and picking
    // one would hit the server's cross-drive gate and 400 (caught in
    // review — chatgpt-codex-connector, P2).
    let resolveSession!: (value: { ok: true; json: () => Promise<{ session: { driveId: string } }> }) => void;
    mockFetchWithAuth.mockReturnValue(new Promise((resolve) => (resolveSession = resolve)));
    // A session id no earlier test fetched — SWR's cache is module-global.
    window.history.replaceState({}, '', '/dashboard/agents?workspace=ses-unresolved&c=conv-1&agent=agent-1');
    render(<AgentsSurface />);

    // Still unresolved: the grid must not be mounted at all (neither as
    // "global" nor with any other guessed driveId) — a loading state, not a
    // wrong one.
    expect(screen.queryByTestId('agent-panes')).toBeNull();

    resolveSession({ ok: true, json: async () => ({ session: { driveId: 'drive-9' } }) });

    await waitFor(() =>
      expect(screen.getByTestId('agent-panes')).toHaveAttribute('data-drive-id', 'drive-9'),
    );
  });
});

describe('onConversationClosed — following the grid\'s own close/rebind', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/dashboard/agents?workspace=ses-1&c=conv-1&agent=agent-1');
    useAgentSurfaceStore.getState().hydrateFromSearch();
  });

  it('follows a rebind of the CURRENTLY selected conversation', async () => {
    const { getByTestId } = render(<AgentsSurface />);
    await waitFor(() => expect(getByTestId('agent-panes')).toBeInTheDocument());

    act(() => getByTestId('fire-conversation-closed-rebind').click());

    expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-next');
    expect(useAgentSurfaceStore.getState().selectedAgentId).toBe('agent-next');
    expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-1');
  });

  it('clears the selection when there was nothing to rebind to and no other chat pane remains', async () => {
    // Keeping the closed id would risk silently reopening it (or hiding a
    // still-open listing elsewhere with no pane here) on the next refresh
    // or deep link — showing "pick a conversation" is honest instead
    // (caught in review; the first pass here left this case untouched).
    const { getByTestId } = render(<AgentsSurface />);
    await waitFor(() => expect(getByTestId('agent-panes')).toBeInTheDocument());

    act(() => getByTestId('fire-conversation-closed-no-rebind').click());

    expect(useAgentSurfaceStore.getState().selectedConversationId).toBeNull();
    expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-1');
  });

  it('retargets to another OPEN chat pane when an ordinary (non-grid-last) close drops the SELECTED conversation', async () => {
    // `next: null` isn't only for "nothing to rebind to" — it's also what an
    // ORDINARY close reports when the grid still has other panes (rebinding
    // only matters for an emptied grid). Left alone, the surface's own
    // selection (and the URL it mirrors to) would keep naming a conversation
    // with no listing left — a refresh or deep link back to this URL would
    // reopen it, silently replacing whatever pane is actually live (caught
    // in review).
    seatTree(
      'ses-1',
      [rootOf('ses-1'), chatNode('n1', 'ses-1', 0, 'conv-1'), chatNode('n2', 'ses-1', 1, 'conv-2')],
      [{ id: 'conv-2', kind: 'chat', title: 'Second', lastMessageAt: null, agentPageId: 'agent-2' }],
    );

    const { getByTestId } = render(<AgentsSurface />);
    await waitFor(() => expect(getByTestId('agent-panes')).toBeInTheDocument());

    act(() => getByTestId('fire-conversation-closed-no-rebind').click());

    expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-2');
    expect(useAgentSurfaceStore.getState().selectedAgentId).toBe('agent-2');
  });

  it('ignores a close for a conversation this surface was not showing', async () => {
    const { getByTestId } = render(<AgentsSurface />);
    await waitFor(() => expect(getByTestId('agent-panes')).toBeInTheDocument());

    act(() => getByTestId('fire-conversation-closed-unrelated').click());

    expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-1');
  });

  it('a stale close (captured before the user picked something else) does not clobber the newer selection', async () => {
    const { getByTestId } = render(<AgentsSurface />);
    await waitFor(() => expect(getByTestId('agent-panes')).toBeInTheDocument());

    // The user switches conversations WHILE a close DELETE for conv-1 is
    // still in flight (this test's "stale" button fires the callback exactly
    // as it was captured on first render, before this switch).
    act(() =>
      useAgentSurfaceStore.getState().selectConversation({
        sessionId: 'ses-1',
        conversationId: 'conv-switched',
        agentId: 'agent-switched',
      }),
    );

    act(() => getByTestId('fire-conversation-closed-stale').click());

    // The stale callback's `conversationId: 'conv-1'` no longer matches the
    // CURRENT selection ('conv-switched'), so it must be ignored — not
    // overwrite the user's newer pick with the stale rebind target.
    expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-switched');
    expect(useAgentSurfaceStore.getState().selectedAgentId).toBe('agent-switched');
  });
});
