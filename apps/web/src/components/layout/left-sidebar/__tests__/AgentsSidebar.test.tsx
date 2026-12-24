/**
 * The Agents sidebar's wiring — **Drive → Session → conversations**.
 *
 * The behaviour worth pinning hardest is the one that has no visible symptom
 * when it breaks: **clicking a row does not navigate**. Selection goes to the
 * store, which writes `?workspace=&c=&agent=` with `pushState`, and the route
 * never changes — so nothing remounts and a live shell or streaming chat
 * survives the click. A regression to `router.push` would look identical on
 * screen and would silently tear down every PTY on the surface.
 *
 * Structural invariants pinned here:
 * - The tree's second level is the SESSION (workspace), and under it its
 *   conversations — never its panes (layout is centre-view state).
 * - Selecting a session opens its most recent CONVERSATION: session, c and
 *   agent land as one transition, so the centre never shows a session with no
 *   conversation resolved.
 * - Spawning a session is ONE act: pick an agent, and the server answers with
 *   the session AND its first conversation (a session is never empty).
 * - The authentication gate is a DISABLED FETCH (null SWR key), not a hidden
 *   list — sessions/chat/panes are open to every authenticated user, not
 *   just admins; the default auth mock below is a plain non-admin user on
 *   purpose, so every test in this file doubles as proof of that.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SWRConfig, useSWRConfig } from 'swr';

const mockPush = vi.fn();
const mockUseAuth = vi.fn();
const mockUseParams = vi.fn<() => { driveId?: string }>(() => ({ driveId: 'drive-1' }));
const mockUsePathname = vi.fn(() => '/dashboard/drive-1/agents');
const mockUseBreakpoint = vi.fn(() => false);

vi.mock('next/navigation', () => ({
  useParams: () => mockUseParams(),
  usePathname: () => mockUsePathname(),
  useRouter: () => ({ push: mockPush }),
}));

vi.mock('@/hooks/useAuth', () => ({ useAuth: () => mockUseAuth() }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => mockUseBreakpoint() }));

const mockUseTouchDevice = vi.fn(() => false);
vi.mock('@/hooks/useTouchDevice', () => ({ useTouchDevice: () => mockUseTouchDevice() }));

interface PageAgentsResult {
  agentsByDrive: {
    driveId: string;
    driveName: string;
    agentCount: number;
    agents: { id: string; title: string | null; driveId: string; sandboxEnabled?: boolean }[];
  }[];
  localEnvsEnabled?: boolean;
  isLoading: boolean;
  isError: boolean;
  mutate: () => void;
}

// Spied, not merely stubbed: the `enabled` argument IS half the auth gate
// (the other half is the null sessions SWR key) — asserting only that nothing
// renders would still pass if the gate were dropped, since the refusal notice
// short-circuits the list anyway.
const defaultPageAgents = (driveId?: string, options?: { enabled?: boolean }): PageAgentsResult => ({
  agentsByDrive: options?.enabled
    ? [
        {
          driveId: 'drive-1',
          driveName: 'Alpha',
          agentCount: 2,
          agents: [
            { id: 'agent-1', title: 'Researcher', driveId: 'drive-1', sandboxEnabled: true },
            // Its sandbox is off: it has no tools to run anything in an environment.
            { id: 'agent-2', title: 'Notetaker', driveId: 'drive-1', sandboxEnabled: false },
          ],
        },
      ]
    : [],
  isLoading: false,
  isError: false,
  mutate: vi.fn(),
});
const mockUsePageAgents = vi.fn(defaultPageAgents);
vi.mock('@/hooks/page-agents/usePageAgents', () => ({
  usePageAgents: (driveId?: string, options?: { enabled?: boolean }) => mockUsePageAgents(driveId, options),
}));

const mockFetchWithAuth = vi.fn();
const mockPost = vi.fn();
const mockDel = vi.fn();
const mockPatch = vi.fn();
vi.mock('@/lib/auth/auth-fetch', async (importOriginal) => {
  // `ApiRequestError` is re-exported from the REAL module (not hand-rolled)
  // so the component's `instanceof` check on a mocked-`del` rejection stays
  // true to the actual class the real `del()` throws.
  const actual = await importOriginal<typeof import('@/lib/auth/auth-fetch')>();
  return {
    ...actual,
    fetchWithAuth: (...args: unknown[]) => mockFetchWithAuth(...args),
    post: (...args: unknown[]) => mockPost(...args),
    del: (...args: unknown[]) => mockDel(...args),
    patch: (...args: unknown[]) => mockPatch(...args),
  };
});

// Sidebar chrome that isn't under test.
vi.mock('@/components/layout/navbar/DriveSwitcher', () => ({ default: () => <div /> }));
vi.mock('../PrimaryNavigation', () => ({ default: () => <div /> }));
vi.mock('../DriveFooter', () => ({ default: () => <div /> }));
vi.mock('../DashboardFooter', () => ({ default: () => <div /> }));

const mockToastError = vi.hoisted(() => vi.fn());
const mockToastSuccess = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: (...args: unknown[]) => mockToastSuccess(...args),
  },
}));

import { within } from '@testing-library/react';
import { ApiRequestError } from '@/lib/auth/auth-fetch';
import AgentsSidebar, { resolveListNotice } from '../AgentsSidebar';
import { useAgentSurfaceStore } from '@/stores/agents/useAgentSurfaceStore';
import {
  useAgentWorkspaceStore,
  __resetWorkspaceQueuesForTests,
} from '@/stores/agent-workspace/useAgentWorkspaceStore';
import type { PaneTarget, WorkspaceNode } from '@pagespace/lib/agent-workspaces/workspace-node';
import type { WorkspaceNodeTarget } from '@pagespace/lib/agent-workspaces/workspace-node-wire';
import { useLayoutStore } from '@/stores/useLayoutStore';
import { useDriveStore, type Drive } from '@/hooks/useDrive';
import { useEditingStore } from '@/stores/useEditingStore';
import { LOCAL_ENV_ENROLLMENT_POLL_MS } from '@/hooks/drive-envs/useDriveEnvs';

const driveFixture = (id: string, name: string, overrides: Partial<Drive> = {}): Drive => ({
  id,
  name,
  slug: name.toLowerCase(),
  ownerId: 'user-1',
  isTrashed: false,
  trashedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  isOwned: true,
  ...overrides,
});

interface SessionFixture {
  workspaceId: string;
  /** The rolling-deploy compat twin the DTO still carries; nothing reads it. */
  sessionId: string;
  driveId: string | null;
  /** The persistent environment this session runs inside — absent means the ephemeral default. */
  envId?: string | null;
  /** When the session was spawned — what files an ephemeral one under "Previous sessions" (before Home existed). */
  createdAt?: string;
  name: string;
  sandboxStatus: 'none' | 'starting' | 'running' | 'ended';
  conversations: { conversationId: string; title: string | null; agentPageId: string | null }[];
  shells: { shellId: string; name: string }[];
  /**
   * THE TREE, exactly as the route serves it. The sidebar seats this into
   * `useAgentWorkspaceStore` and then renders the STORE — so a fixture and the
   * rows it produces cannot disagree the way a `workspace` grid and a
   * `conversations` list once could.
   */
  rev?: number;
  nodes?: WorkspaceNode[];
  targets?: WorkspaceNodeTarget[];
}

const WS = 'ses-1';
/** The root a seeded workspace carries — its id is the workspace's own. */
const treeRoot: WorkspaceNode = { nodeType: 'root', id: WS, parentId: null, position: 0, axis: 'row' };

function paneNode(
  id: string,
  parentId: string,
  position: number,
  target: PaneTarget | null,
): WorkspaceNode {
  return { nodeType: 'pane', id, parentId, position, target };
}
const chatNode = (id: string, parentId: string, position: number, conversationId: string) =>
  paneNode(id, parentId, position, { kind: 'chat', id: conversationId });
const pageNode = (id: string, parentId: string, position: number, pageId: string) =>
  paneNode(id, parentId, position, { kind: 'page', id: pageId });

const SESSION: SessionFixture = {
  // The listing spreads AgentSessionDTO, which carries the canonical id AND
  // the rolling-deploy compat twin. The sidebar reads the canonical one.
  workspaceId: WS,
  sessionId: WS,
  driveId: 'drive-1',
  name: 'api refactor',
  sandboxStatus: 'running',
  conversations: [
    { conversationId: 'conv-1', title: 'First chat', agentPageId: 'agent-1' },
    { conversationId: 'conv-2', title: 'Second chat', agentPageId: 'agent-1' },
  ],
  shells: [],
};

interface EnvFixture {
  id: string;
  name: string;
  status: 'none' | 'running' | 'stopped' | 'connecting' | 'connected' | 'disconnected';
  substrate?: 'sprite' | 'local';
  label?: string;
  enrolled?: boolean;
  /** The owner's default env (single-sandbox model). Absent = an ordinary env. */
  isHome?: boolean;
  createdAt?: string;
  ownerId?: string;
  visibleToGlobalAssistant?: boolean;
}

/**
 * Serve a listing the way the ROUTE serves one: threads, shells, and the tree —
 * plus the drive's ENVIRONMENTS, which the sidebar reads from a second endpoint.
 * Default empty, so every pre-environments test in this file keeps describing a
 * drive that has none and its flat session list is unchanged.
 */
/** What `GET …/envs/<id>/activity` would answer — the sidebar must never ask (the panel lives on the settings page). */
let activityRows: Array<Record<string, unknown>> = [];

const respondWithSessions = (
  sessions: SessionFixture[],
  envs: EnvFixture[] = [],
  /**
   * Fails the ENVIRONMENTS endpoint only, leaving the sessions listing healthy.
   * A function so a test can flip it between renders (fail, then retry and
   * succeed) without rebuilding the whole implementation.
   */
  envsFail: () => boolean = () => false,
) => {
  mockFetchWithAuth.mockImplementation(async (url: string, init?: { method?: string }) => {
    if (url === '/api/user/builtin-agents') return Response.json({ agents: [] });
    // The owner-only activity read: answered from `activityRows` so a stray request would render, and matched BEFORE the listing so it is never mistaken for one.
    if (typeof url === 'string' && url.endsWith('/activity')) {
      return { ok: true, status: 200, json: async () => ({ activity: activityRows }) };
    }
    if (typeof url === 'string' && url.includes('/envs')) {
      if (envsFail()) return { ok: false, status: 500, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          envs: envs.map((env) => ({ driveId: 'drive-1', createdAt: '2026-08-01T00:00:00.000Z', ...env })),
        }),
      };
    }
    // A node WRITE that never settles, so what these assertions read is the
    // optimistic apply — what the user sees the instant they click. The same
    // discipline the store's own suite runs on.
    if (typeof url === 'string' && url.includes('/nodes') && init?.method === 'POST') {
      return new Promise<never>(() => {});
    }
    // The sidebar seats the tree from the LISTING; the per-workspace node read
    // only fires from a surface that mounts `useWorkspaceLayoutSync`, which this
    // suite never renders. Answering rev 0 keeps an accidental one honest —
    // the store's own guard drops a snapshot older than what it holds.
    if (typeof url === 'string' && url.includes('/nodes')) {
      return { ok: true, status: 200, json: async () => ({ rev: 0, nodes: [], targets: [] }) };
    }
    return {
      ok: true,
      json: async () => ({
        sessions: sessions.map((session) => ({
          rev: 1,
          nodes: [],
          targets: [],
          ...session,
        })),
      }),
    };
  });
};

/** A fresh SWR cache per render — tests must not serve each other's sessions. */
const renderSidebar = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <AgentsSidebar />
    </SWRConfig>,
  );

/**
 * The sidebar plus a handle on the SWR cache it is actually using.
 *
 * `renderSidebar` gives each test its own isolated provider, which is what
 * keeps them from leaking cache into each other — and also means the `mutate`
 * exported from `swr` addresses a different cache entirely. A test that needs
 * to force a revalidation (rather than wait for one the component never
 * schedules) has to reach the provider from INSIDE it, which is what this
 * one-line probe is for.
 */
const renderSidebarWithMutate = () => {
  const captured: { revalidate: (key: string) => Promise<unknown> } = {
    revalidate: async () => undefined,
  };
  const Probe = () => {
    const { mutate } = useSWRConfig();
    captured.revalidate = (key: string) => mutate(key);
    return null;
  };
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <Probe />
      <AgentsSidebar />
    </SWRConfig>,
  );
  return captured;
};

beforeEach(() => {
  vi.clearAllMocks();
  // `clearAllMocks` clears calls, not implementations — a `mockImplementation`
  // from one test would otherwise leak into the next.
  mockUsePageAgents.mockImplementation(defaultPageAgents);
  window.history.replaceState({}, '', '/dashboard/drive-1/agents');
  useAgentSurfaceStore.setState({
    driveId: 'drive-1',
    selectedSessionId: null,
    selectedConversationId: null,
    selectedAgentId: null,
  });
  useLayoutStore.setState({ leftSheetOpen: false });
  // The roster is the canonical drive-group source in global mode — reset per
  // test so one test's fixture never leaks into the next via the persisted
  // store.
  useDriveStore.setState({ drives: [] });
  // Same leak risk for the tree: two tests opening the same workspace id would
  // otherwise see each other's nodes, since nothing else clears this store.
  __resetWorkspaceQueuesForTests();
  // Same reason, one store over: the environment dialogs register an editing
  // session while open, and a test that unmounts mid-dialog leaves it
  // registered. A leaked session is not inert — `isEditingActive()` gates the
  // quick-create hotkey handler, so the next test's keypress would silently do
  // nothing.
  useEditingStore.getState().clearAllSessions();
  // Deliberately a PLAIN, non-admin user: sessions/chat/panes are open to
  // every authenticated user now, so every test in this file that relies on
  // this default doubles as proof a non-admin gets full access too.
  mockUseAuth.mockReturnValue({ user: { role: 'user' }, isLoading: false });
  mockUseParams.mockReturnValue({ driveId: 'drive-1' });
  mockUsePathname.mockReturnValue('/dashboard/drive-1/agents');
  mockUseBreakpoint.mockReturnValue(false);
  mockUseTouchDevice.mockReturnValue(false);
  respondWithSessions([SESSION]);
});

describe('AgentsSidebar', () => {
  test("lists the drive's sessions for a non-admin authenticated user", async () => {
    renderSidebar();
    expect(await screen.findByText('api refactor')).toBeDefined();
    expect(mockFetchWithAuth).toHaveBeenCalledWith('/api/agent-workspaces?driveId=drive-1');
  });

  test('tints the selected session row with the selected token, not the hover token', async () => {
    useAgentSurfaceStore.setState({ selectedSessionId: WS });

    renderSidebar();

    await screen.findByText('api refactor');
    // The RowMenu wrapper is the element that carries the row's fill. Split into
    // class TOKENS so the inactive `hover:bg-accent` cannot satisfy a substring
    // match — hover and selected are deliberately different tokens now.
    const row = screen.getByTestId(`sidebar-session-${WS}`).firstElementChild as HTMLElement;
    const tokens = row.className.split(/\s+/);
    expect(tokens).toContain('bg-primary-soft');
    expect(tokens).not.toContain('bg-accent');
  });

  test('refuses when signed out, and makes no request on their behalf', () => {
    mockUseAuth.mockReturnValue({ user: null, isLoading: false });

    renderSidebar();

    expect(screen.getByText(/sign in to view your sessions/i)).toBeDefined();
    expect(screen.queryByText('api refactor')).toBeNull();
    // The load-bearing half: neither fetch is ever made, rather than made and
    // discarded.
    expect(mockFetchWithAuth).not.toHaveBeenCalled();
    expect(mockUsePageAgents).toHaveBeenCalledWith(undefined, { enabled: false });
  });

  test('shows the cold-load state rather than the empty notice', () => {
    mockFetchWithAuth.mockReturnValue(new Promise(() => {})); // never resolves

    renderSidebar();

    expect(screen.getByText(/loading sessions/i)).toBeDefined();
    expect(screen.queryByText(/no sessions/i)).toBeNull();
  });

  test('a failed load with nothing cached shows the error, with a way out', async () => {
    mockFetchWithAuth.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });

    renderSidebar();

    expect(await screen.findByText(/failed to load sessions/i)).toBeDefined();
    expect(screen.getByText('Retry')).toBeDefined();
  });

  test('an empty drive still offers the affordance that fixes it', async () => {
    // An empty state with no way out of it is a dead end.
    respondWithSessions([]);

    renderSidebar();

    expect(await screen.findByText(/no sessions in this drive/i)).toBeDefined();
    expect(screen.getByLabelText('New session')).toBeDefined();
  });

  /**
   * THE MEMBERSHIP RULE, and the one this suite guards hardest.
   *
   * Every member of a workspace has a row, whether or not it is on the screen.
   * A thread with no node at all (#2373 — placement is best-effort, so "created
   * but never placed" is a resting state), a thread whose node is PARKED
   * (closing a pane no longer destroys it), and a page pane in either state.
   */
  describe('the workspace tree', () => {
    const nodes = [treeRoot, chatNode('n1', WS, 0, 'conv-1'), chatNode('n2', WS, 1, 'conv-2')];

    test("lists a session's threads when its tree holds no nodes at all", async () => {
      // Every thread is unplaced — a workspace nothing has ever been placed into.
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));

      expect(screen.getByText('Researcher — First chat')).toBeDefined();
      expect(screen.getByText('Researcher — Second chat')).toBeDefined();
    });

    test('renders a thread that has NO node, alongside the ones that do', async () => {
      respondWithSessions([
        {
          ...SESSION,
          conversations: [...SESSION.conversations, { conversationId: 'conv-3', title: 'Unplaced', agentPageId: 'agent-1' }],
          rev: 1,
          nodes,
        },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));

      expect(screen.getByText('Researcher — First chat')).toBeDefined();
      expect(screen.getByText('Researcher — Unplaced')).toBeDefined();
    });

    test('renders every thread the tree holds, however deeply nested', async () => {
      // This used to be about a PARKED thread — a member not on the screen,
      // rendered dimmed and titled "(not open)". There is no such member, so
      // what is left to hold down is that DEPTH does not hide a row either.
      respondWithSessions([
        {
          ...SESSION,
          rev: 1,
          nodes: [
            treeRoot,
            chatNode('n1', WS, 0, 'conv-1'),
            { nodeType: 'split', id: 's1', parentId: WS, position: 1, axis: 'column' },
            chatNode('n2', 's1', 0, 'conv-2'),
            pageNode('n4', 's1', 1, 'page-9'),
          ],
        },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));

      const rows = screen.getAllByTestId('sidebar-conversation-row');
      expect(rows).toHaveLength(2);
      expect(within(rows[0]).getByTitle('Researcher — First chat')).toBeDefined();
      expect(within(rows[1]).getByTitle('Researcher — Second chat')).toBeDefined();
    });

    test('lists a PAGE pane as its own row, titled from targets[]', async () => {
      respondWithSessions([
        {
          ...SESSION,
          rev: 1,
          nodes: [...nodes, pageNode('n3', WS, 2, 'page-1')],
          targets: [{ id: 'page-1', kind: 'page', title: 'Spec doc', lastMessageAt: null, agentPageId: null }],
        },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));

      expect(screen.getByText('Spec doc')).toBeDefined();
    });

    test('lists a page pane nested inside a split, not only the root’s own children', async () => {
      // The successor to a test about PARKED page panes. The trap it guarded —
      // a renderer that shows only part of the membership — is now only
      // reachable through depth, so that is what it walks.
      respondWithSessions([
        {
          ...SESSION,
          rev: 1,
          nodes: [
            treeRoot,
            { nodeType: 'split', id: 's1', parentId: WS, position: 0, axis: 'column' },
            chatNode('n1', 's1', 0, 'conv-1'),
            pageNode('n3', 's1', 1, 'page-1'),
          ],
          targets: [{ id: 'page-1', kind: 'page', title: 'Spec doc', lastMessageAt: null, agentPageId: null }],
        },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));

      expect(screen.getByTitle('Spec doc')).toBeDefined();
    });

    test('falls back to a generic title for a page whose target the viewer cannot resolve', async () => {
      // No `targets[]` entry — gone, or not this viewer's to read. The node
      // still renders and is still closable; it must not collapse to nothing.
      respondWithSessions([{ ...SESSION, rev: 1, nodes: [...nodes, pageNode('n3', WS, 2, 'page-1')] }]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));

      expect(screen.getByText('Page')).toBeDefined();
    });
  });

  /**
   * THE MENU AND THE ACTION READ ONE STATE.
   *
   * They used to read two — a server annotation up to 120 seconds old, and the
   * store — so a row could offer "Close pane" for a node the store knew was
   * already gone, and the click then meant something else entirely.
   */
  describe('the close decision', () => {
    test('a thread ON THE GRID offers "Close pane", and closing DESTROYS its node without a DELETE', async () => {
      respondWithSessions([
        { ...SESSION, rev: 1, nodes: [treeRoot, chatNode('n1', WS, 0, 'conv-1'), chatNode('n2', WS, 1, 'conv-2')] },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));
      const row = screen.getAllByTestId('sidebar-conversation-row')[0];
      fireEvent.contextMenu(row);
      await user.click(await screen.findByText('Close pane'));

      // No DELETE: closing a PANE is a tree write, not a conversation act. The
      // node is gone rather than left parked with a null parent.
      expect(mockDel).not.toHaveBeenCalled();
      const nodes = useAgentWorkspaceStore.getState().workspaces[WS]?.nodes ?? [];
      expect(nodes.find((node) => node.id === 'n1')).toBeUndefined();
    });

    test('a thread with NO node offers "Close conversation", and closing DELETEs the listing', async () => {
      mockDel.mockResolvedValue({});
      // No nodes at all — every thread is unplaced.
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));
      const row = screen.getAllByTestId('sidebar-conversation-row')[0];
      fireEvent.contextMenu(row);
      await user.click(await screen.findByText('Close conversation'));

      await waitFor(() =>
        expect(mockDel).toHaveBeenCalledWith('/api/agent-workspaces/ses-1/conversations/conv-1'),
      );
    });

    test('a thread this workspace does not hold offers "Close conversation"', async () => {
      // The row comes from the conversation listing, and the tree has no node
      // for it — so there is no pane to close and the click goes to the listing
      // route. Under the previous model this case was a PARKED node, which is a
      // state that no longer exists.
      mockDel.mockResolvedValue({});
      respondWithSessions([{ ...SESSION, rev: 1, nodes: [treeRoot] }]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));
      const row = screen.getAllByTestId('sidebar-conversation-row')[0];
      fireEvent.contextMenu(row);
      await user.click(await screen.findByText('Close conversation'));

      await waitFor(() =>
        expect(mockDel).toHaveBeenCalledWith('/api/agent-workspaces/ses-1/conversations/conv-1'),
      );
    });

    /**
     * The agreement itself. A broadcast DESTROYS the node between the render and
     * the click; the menu must have already followed it, because both read the
     * same live tree rather than the snapshot the row arrived on.
     */
    test('follows a live broadcast: a thread whose node goes out from under the sidebar switches to closing the THREAD', async () => {
      respondWithSessions([{ ...SESSION, rev: 1, nodes: [treeRoot, chatNode('n1', WS, 0, 'conv-1')] }]);
      mockDel.mockResolvedValue({});
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));
      expect(await screen.findByTitle('Researcher — First chat')).toBeDefined();

      // Somebody else closed the pane. No poll, no refetch — just the event.
      // Closing DESTROYS the node, so the broadcast carries a tree without it
      // and the row falls back to the listing's own "(not in this session)".
      act(() => {
        useAgentWorkspaceStore.getState().applyRemoteUpdate({
          workspaceId: WS,
          rev: 2,
          nodes: [treeRoot],
        });
      });

      expect(await screen.findByTitle('Researcher — First chat (not in this session)')).toBeDefined();
      const row = screen.getAllByTestId('sidebar-conversation-row')[0];
      fireEvent.contextMenu(row);
      await user.click(await screen.findByText('Close conversation'));

      await waitFor(() =>
        expect(mockDel).toHaveBeenCalledWith('/api/agent-workspaces/ses-1/conversations/conv-1'),
      );
    });

    test('closing a page pane row DESTROYS its node', async () => {
      respondWithSessions([
        {
          ...SESSION,
          rev: 1,
          nodes: [treeRoot, chatNode('n1', WS, 0, 'conv-1'), pageNode('n3', WS, 1, 'page-1')],
          targets: [{ id: 'page-1', kind: 'page', title: 'Spec doc', lastMessageAt: null, agentPageId: null }],
        },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));
      fireEvent.contextMenu(screen.getByText('Spec doc').closest('[data-slot="row-menu"]') ?? screen.getByText('Spec doc'));
      await user.click(await screen.findByText('Close'));

      // The node is gone rather than left with a null parent. The listing route
      // is untouched: closing a PANE is a tree write, not a conversation act.
      const destroyed = useAgentWorkspaceStore.getState().workspaces[WS]?.nodes.find((node) => node.id === 'n3');
      expect(destroyed).toBeUndefined();
      expect(mockDel).not.toHaveBeenCalled();
    });

    test('clicking a page pane row focuses it and selects the session', async () => {
      // It used to read "Show" and un-park the node; a row's only affordance
      // when its node was off the screen. Every row's node is on screen, so the
      // click is focus.
      respondWithSessions([
        {
          ...SESSION,
          rev: 1,
          nodes: [treeRoot, chatNode('n1', WS, 0, 'conv-1'), pageNode('n3', WS, 1, 'page-1')],
          targets: [{ id: 'page-1', kind: 'page', title: 'Spec doc', lastMessageAt: null, agentPageId: null }],
        },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));
      await user.click(screen.getByTitle('Spec doc'));

      expect(useAgentWorkspaceStore.getState().workspaces[WS]?.activeNodeId).toBe('n3');
      expect(useAgentSurfaceStore.getState().selectedSessionId).toBe(WS);
    });
  });

  describe('the live tree', () => {
    test('a pane placed by an agent appears without a refetch', async () => {
      respondWithSessions([
        {
          ...SESSION,
          conversations: [],
          rev: 1,
          nodes: [treeRoot],
        },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));
      expect(screen.queryByText('Spec doc')).toBeNull();
      const callsBefore = mockFetchWithAuth.mock.calls.length;

      act(() => {
        useAgentWorkspaceStore.getState().hydrateFromServer(WS, {
          rev: 2,
          nodes: [treeRoot, pageNode('n9', WS, 0, 'page-9')],
          targets: [{ id: 'page-9', kind: 'page', title: 'Spec doc', lastMessageAt: null, agentPageId: null }],
        });
      });

      expect(await screen.findByText('Spec doc')).toBeDefined();
      expect(mockFetchWithAuth.mock.calls.length).toBe(callsBefore);
    });

    test('selecting a session opens the ACTIVE pane\'s own conversation', async () => {
      respondWithSessions([
        { ...SESSION, rev: 1, nodes: [treeRoot, chatNode('n1', WS, 0, 'conv-1'), chatNode('n2', WS, 1, 'conv-2')] },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('api refactor');
      act(() => {
        useAgentWorkspaceStore.getState().selectNode(WS, 'n2');
      });
      await user.click(screen.getByText('api refactor'));

      expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-2');
    });
  });

  describe('selection', () => {
    test('clicking a session opens its most recent conversation WITHOUT navigating', async () => {
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByText('api refactor'));

      // One transition carrying all three ids — the centre never sees a
      // session with no conversation resolved.
      expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-1');
      expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-1');
      expect(useAgentSurfaceStore.getState().selectedAgentId).toBe('agent-1');
      expect(window.location.search).toBe('?workspace=ses-1&c=conv-1&agent=agent-1');
      // The whole point: no route change, so nothing remounts.
      expect(mockPush).not.toHaveBeenCalled();
    });

    test('clicking a shell-only session (no conversations) falls back to opening its first shell', async () => {
      respondWithSessions([
        { ...SESSION, conversations: [], shells: [{ shellId: 'shell-fallback-1', name: 'Shell' }] },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByText('api refactor'));

      expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-1');
      // The node holds an ID and nothing else — the shell's NAME is resolved
      // per viewer beside the tree, so it is not carried into the placement.
      const placed = useAgentWorkspaceStore.getState().workspaces['ses-1']?.nodes ?? [];
      expect(placed.filter((node) => node.nodeType === 'pane')).toHaveLength(1);
      expect(placed.find((node) => node.nodeType === 'pane')?.target).toEqual({
        kind: 'terminal',
        id: 'shell-fallback-1',
      });
    });

    test('clicking a conversation selects it under its session, still without navigating', async () => {
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));
      await user.click(await screen.findByText('Researcher — Second chat'));

      expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-1');
      expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-2');
      expect(window.location.search).toBe('?workspace=ses-1&c=conv-2&agent=agent-1');
      expect(mockPush).not.toHaveBeenCalled();
    });

    test('closes the left sheet on a narrow viewport', async () => {
      // Selection no longer navigates, and navigation is what used to close the
      // sheet — so on mobile the user would pick a row and keep staring at the
      // sidebar covering their choice.
      mockUseBreakpoint.mockReturnValue(true);
      useLayoutStore.setState({ leftSheetOpen: true });
      const user = userEvent.setup();
      const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation(
        (query: string) =>
          ({
            matches: true,
            media: query,
            onchange: null,
            addEventListener: () => {},
            removeEventListener: () => {},
            addListener: () => {},
            removeListener: () => {},
            dispatchEvent: () => false,
          }) as unknown as MediaQueryList,
      );

      renderSidebar();
      await user.click(await screen.findByText('api refactor'));

      expect(useLayoutStore.getState().leftSheetOpen).toBe(false);
      matchMediaSpy.mockRestore();
    });
  });

  describe('running dot', () => {
    test('lights a session whose sandbox is running', async () => {
      renderSidebar();
      await screen.findByText('api refactor');
      expect(screen.getByLabelText('Sandbox running')).toBeDefined();
    });

    test('shows no dot for a session with no sandbox', async () => {
      respondWithSessions([{ ...SESSION, sandboxStatus: 'none' }]);
      renderSidebar();
      await screen.findByText('api refactor');
      expect(screen.queryByLabelText('Sandbox running')).toBeNull();
    });

    test('is announced as an image with its name — a plain span aria-label is not announced by most screen readers', async () => {
      renderSidebar();
      await screen.findByText('api refactor');
      // getByRole('img', {name}) only matches elements a screen reader would
      // actually announce as a named object — the bar a bare aria-label span
      // fails.
      expect(screen.getByRole('img', { name: 'Sandbox running' })).toBeDefined();
    });
  });

  describe('conversation sub-item labels', () => {
    test('composes <Agent> — <title> once a title is populated', async () => {
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));

      expect(screen.getByText('Researcher — First chat')).toBeDefined();
      expect(screen.getByText('Researcher — Second chat')).toBeDefined();
    });

    test('shows just the agent name when no title has been set yet', async () => {
      respondWithSessions([
        {
          ...SESSION,
          conversations: [{ conversationId: 'conv-1', title: null, agentPageId: 'agent-1' }],
        },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));

      expect(screen.getByText('Researcher')).toBeDefined();
      expect(screen.queryByText(/—/)).toBeNull();
    });

    test('falls back to "Global Assistant" for a null agentPageId, and "Agent" for an unknown one', async () => {
      respondWithSessions([
        {
          ...SESSION,
          conversations: [
            { conversationId: 'conv-1', title: null, agentPageId: null },
            { conversationId: 'conv-2', title: null, agentPageId: 'agent-deleted' },
          ],
        },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));

      expect(screen.getByText('Global Assistant')).toBeDefined();
      expect(screen.getByText('Agent')).toBeDefined();
    });
  });

  describe('shells', () => {
    test('renders each shell as its own row, not a count', async () => {
      respondWithSessions([
        { ...SESSION, shells: [{ shellId: 'shell-a', name: 'shell-1' }, { shellId: 'shell-b', name: 'shell-2' }] },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));

      expect(screen.getByText('shell-1')).toBeDefined();
      expect(screen.getByText('shell-2')).toBeDefined();
      expect(screen.queryByText(/shells$/)).toBeNull();
    });

    test('clicking a shell selects its session and opens its terminal pane', async () => {
      respondWithSessions([{ ...SESSION, shells: [{ shellId: 'shell-a', name: 'shell-1' }] }]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));
      await user.click(await screen.findByText('shell-1'));

      expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-1');
      const placed = useAgentWorkspaceStore.getState().workspaces['ses-1']?.nodes ?? [];
      expect(placed.find((node) => node.nodeType === 'pane')?.target).toEqual({
        kind: 'terminal',
        id: 'shell-a',
      });
    });

    // issue #2295: `openShell` runs the SAME shared placement policy an
    // agent's own open does, so it is a second, independent path into the
    // eviction rules — reachable without ever mounting the pane grid. A node
    // showing a conversation absent from THIS workspace's own live listing
    // (closed-in-workspace) must not be displaced because the user reattached
    // an unrelated shell.
    test('reattaching a shell does not evict a pane showing a conversation closed out of the session', async () => {
      // `conv-closed` is deliberately absent from `conversations` — this
      // workspace's own live listing — simulating it having been closed out
      // while its node is still bound to it.
      respondWithSessions([
        {
          ...SESSION,
          conversations: [],
          shells: [{ shellId: 'shell-a', name: 'shell-1' }],
          rev: 1,
          nodes: [treeRoot, chatNode('n1', WS, 0, 'conv-closed')],
        },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));
      await user.click(await screen.findByText('shell-1'));

      const panes = (useAgentWorkspaceStore.getState().workspaces[WS]?.nodes ?? []).filter(
        (node) => node.nodeType === 'pane',
      );
      // Protected: the original node still shows conv-closed, and is still on
      // the grid rather than having been parked to make room.
      const survivor = panes.find((node) => node.id === 'n1');
      expect(survivor?.target).toEqual({ kind: 'chat', id: 'conv-closed' });
      expect(survivor?.parentId).not.toBeNull();
      // The shell opened in a NEW node instead of displacing it.
      expect(panes.find((node) => node.target?.kind === 'terminal')?.target).toEqual({
        kind: 'terminal',
        id: 'shell-a',
      });
      expect(panes).toHaveLength(2);
    });
  });

  describe('new session', () => {
    test('the inline "+" opens a searchable agent palette; picking an agent advances to a naming step, and submitting blank still spawns the session AND its first conversation, landing inside it', async () => {
      mockPost.mockResolvedValue({ session: { workspaceId: 'ses-new', sessionId: 'ses-new' }, conversationId: 'conv-new' });
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('api refactor');
      await user.click(screen.getByLabelText('New session'));
      await user.click(await screen.findByText('Researcher'));

      // Naming step: input starts empty with the agent's title as placeholder.
      const nameInput = await screen.findByPlaceholderText('Researcher');
      expect(nameInput).toHaveValue('');
      await user.type(nameInput, '{Enter}');

      await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
      expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
        driveId: 'drive-1',
                agentPageId: 'agent-1',
        name: '',
      });
      await waitFor(() =>
        expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-new'),
      );
      // Landed IN the first conversation — no empty-session state is visible.
      expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-new');
      expect(useAgentSurfaceStore.getState().selectedAgentId).toBe('agent-1');
    });

    test('the drive palette also offers Global Assistant, first — picking it spawns a session in THIS drive with no agent', async () => {
      mockPost.mockResolvedValue({ session: { workspaceId: 'ses-new', sessionId: 'ses-new' }, conversationId: 'conv-new' });
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('api refactor');
      await user.click(screen.getByLabelText('New session'));
      await user.click(await screen.findByText('Global Assistant'));

      const nameInput = await screen.findByPlaceholderText('Global Assistant');
      expect(nameInput).toHaveValue('');
      await user.type(nameInput, '{Enter}');

      await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
      // Drive-scoped, not the global assistant group: driveId stays 'drive-1'.
      expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
        driveId: 'drive-1',
                agentPageId: null,
        name: '',
      });
      await waitFor(() =>
        expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-new'),
      );
      expect(useAgentSurfaceStore.getState().selectedAgentId).toBeNull();
    });

    test('spawning a shell-first session places its shell in the new workspace, addressed by id alone', async () => {
      mockPost.mockResolvedValue({ session: { workspaceId: 'ses-new', sessionId: 'ses-new' }, shellId: 'shell-new', shellName: 'Shell 2' });
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('api refactor');
      await user.click(screen.getByLabelText('New session'));
      await user.click(await screen.findByText('Shell'));

      const nameInput = await screen.findByPlaceholderText('Shell');
      await user.type(nameInput, 'My Custom Session{Enter}');

      await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
      // The shell's NAME is deliberately not carried: a node holds an id, and
      // the title is resolved per viewer beside the tree, so the pane header
      // and the sidebar row read one authorized answer rather than two copies.
      await waitFor(() => {
        const panes = (useAgentWorkspaceStore.getState().workspaces['ses-new']?.nodes ?? []).filter(
          (node) => node.nodeType === 'pane',
        );
        expect(panes.map((node) => node.target)).toEqual([{ kind: 'terminal', id: 'shell-new' }]);
      });
    });

    test('a drive with no agents still offers Shell — no empty chooser', async () => {
      mockUsePageAgents.mockImplementation(() => ({
        agentsByDrive: [],
        isLoading: false,
        isError: false,
        mutate: vi.fn(),
      }));
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('api refactor');
      await user.click(screen.getByLabelText('New session'));

      expect(await screen.findByText('Shell')).toBeDefined();
      expect(screen.queryByText('Researcher')).toBeNull();
    });
  });

  describe('end session', () => {
    test('confirming ends it: DELETE, tree forgotten, selection cleared, list refetched', async () => {
      // The DELETE takes the row out of the listing too, as the route does —
      // otherwise the refetch it triggers would legitimately re-seat the very
      // tree this assertion is about.
      mockDel.mockImplementation(async () => {
        respondWithSessions([]);
      });
      // The session is open in the centre, with a persisted pane grid.
      useAgentSurfaceStore.setState({
        selectedSessionId: 'ses-1',
        selectedConversationId: 'conv-1',
        selectedAgentId: 'agent-1',
      });
      useAgentWorkspaceStore
        .getState()
        .hydrateFromServer(WS, { rev: 1, nodes: [treeRoot, chatNode('n1', WS, 0, 'conv-1')], targets: [] });
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('api refactor');
      await user.click(screen.getByLabelText('End session'));
      // Destructive and irreversible-ish (the sandbox dies): confirmed, never
      // one accidental hover-click.
      const dialog = await screen.findByRole('alertdialog');
      const fetchesBefore = mockFetchWithAuth.mock.calls.length;
      await user.click(within(dialog).getByRole('button', { name: 'End session' }));

      await waitFor(() => expect(mockDel).toHaveBeenCalledWith('/api/agent-workspaces/ses-1'));
      expect(useAgentWorkspaceStore.getState().workspaces['ses-1']).toBeUndefined();
      expect(useAgentSurfaceStore.getState().selectedSessionId).toBeNull();
      await waitFor(() => expect(mockFetchWithAuth.mock.calls.length).toBeGreaterThan(fetchesBefore));
    });

    test('cancelling ends nothing', async () => {
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('api refactor');
      await user.click(screen.getByLabelText('End session'));
      const dialog = await screen.findByRole('alertdialog');
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

      expect(mockDel).not.toHaveBeenCalled();
    });

    test('the tree, selection, and sidebar row drop instantly — before the sandbox-kill DELETE resolves, not after', async () => {
      // The whole point: ending a session must not wait on the sandbox
      // teardown this DELETE triggers server-side, which can take real
      // seconds. Everything user-visible updates the moment the user
      // confirms, not once the request comes back.
      let resolveDel!: () => void;
      mockDel.mockReturnValue(new Promise<void>((resolve) => (resolveDel = resolve)));
      useAgentSurfaceStore.setState({
        selectedSessionId: 'ses-1',
        selectedConversationId: 'conv-1',
        selectedAgentId: 'agent-1',
      });
      useAgentWorkspaceStore
        .getState()
        .hydrateFromServer(WS, { rev: 1, nodes: [treeRoot, chatNode('n1', WS, 0, 'conv-1')], targets: [] });
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('api refactor');
      await user.click(screen.getByLabelText('End session'));
      const dialog = await screen.findByRole('alertdialog');
      await user.click(within(dialog).getByRole('button', { name: 'End session' }));

      await waitFor(() => expect(mockDel).toHaveBeenCalledWith('/api/agent-workspaces/ses-1'));
      // Still pending — nothing has resolved yet.
      expect(useAgentWorkspaceStore.getState().workspaces['ses-1']).toBeUndefined();
      expect(useAgentSurfaceStore.getState().selectedSessionId).toBeNull();
      expect(screen.queryByText('api refactor')).toBeNull();

      resolveDel();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    test('a failed end-session re-reads the tree and restores the selection, but does not yank the user back if they already navigated elsewhere', async () => {
      // `selectSession` also pushes a URL — restoring a stale selection on a
      // rare rollback must not silently override wherever the user has since
      // navigated during this request's round trip.
      let rejectDel!: (error: unknown) => void;
      mockDel.mockReturnValue(new Promise((_resolve, reject) => (rejectDel = reject)));
      useAgentSurfaceStore.setState({
        selectedSessionId: 'ses-1',
        selectedConversationId: 'conv-1',
        selectedAgentId: 'agent-1',
      });
      useAgentWorkspaceStore
        .getState()
        .hydrateFromServer(WS, { rev: 1, nodes: [treeRoot, chatNode('n1', WS, 0, 'conv-1')], targets: [] });
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('api refactor');
      await user.click(screen.getByLabelText('End session'));
      const dialog = await screen.findByRole('alertdialog');
      await user.click(within(dialog).getByRole('button', { name: 'End session' }));
      await waitFor(() => expect(mockDel).toHaveBeenCalledWith('/api/agent-workspaces/ses-1'));

      // While that DELETE is still pending, the user navigates to a
      // different session entirely.
      useAgentSurfaceStore.getState().selectSession('ses-2');

      rejectDel(new Error('boom'));
      await waitFor(() => expect(mockToastError).toHaveBeenCalled());

      // The tree is re-READ rather than restored from a client snapshot: the
      // store keeps no copy of its own any more, and the server's is the only
      // honest one. The rollback's job is to ask for it.
      await waitFor(() =>
        expect(mockFetchWithAuth).toHaveBeenCalledWith('/api/agent-workspaces/ses-1/nodes'),
      );
      // ...but the user's own, later navigation stands — not clobbered back
      // to the session whose end just failed.
      expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-2');
    });
  });

  describe('session row menu', () => {
    test('the 3-dots button is auto-revealed on a touch device', async () => {
      mockUseTouchDevice.mockReturnValue(true);
      renderSidebar();

      await screen.findByText('api refactor');
      expect(screen.getByLabelText('Session actions').className).toContain('opacity-100');
    });

    test('the 3-dots button is hover-revealed (opacity-0 at rest) on a non-touch device', async () => {
      renderSidebar();

      await screen.findByText('api refactor');
      expect(screen.getByLabelText('Session actions').className).toContain('opacity-0');
    });

    test('"End session" from the context menu opens the same confirm dialog as the inline X', async () => {
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('api refactor');
      fireEvent.contextMenu(screen.getByText('api refactor'));
      await user.click(await screen.findByText('End session'));

      expect(await screen.findByRole('alertdialog')).toBeDefined();
    });

    /**
     * Until this landed a session's name was written once at spawn and never
     * again — and a session an AGENT minted passed no name at all, so it sat
     * here as the literal fallback "Session" with no way to fix it.
     */
    test('"Rename" PATCHes the session and closes the dialog', async () => {
      const user = userEvent.setup();
      mockPatch.mockResolvedValue({});
      renderSidebar();

      await screen.findByText('api refactor');
      await user.click(screen.getByLabelText('Session actions'));
      await user.click(await screen.findByText('Rename'));

      const dialog = await screen.findByRole('dialog');
      const input = within(dialog).getByLabelText('Name');
      await user.clear(input);
      await user.type(input, 'Deploy work');
      await user.click(within(dialog).getByRole('button', { name: 'Rename' }));

      expect(mockPatch).toHaveBeenCalledWith('/api/agent-workspaces/ses-1', { name: 'Deploy work' });
    });

    test('"Rename" does not call the API when the name is unchanged', async () => {
      // Our own guard, not the server's: a no-op rename should not spend a
      // round trip, and a blank one would be a 400.
      const user = userEvent.setup();
      mockPatch.mockResolvedValue({});
      renderSidebar();

      await screen.findByText('api refactor');
      await user.click(screen.getByLabelText('Session actions'));
      await user.click(await screen.findByText('Rename'));

      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Rename' }));

      expect(mockPatch).not.toHaveBeenCalled();
    });

    test('the 3-dots dropdown opens the End-session item, driving the same handler', async () => {
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('api refactor');
      await user.click(screen.getByLabelText('Session actions'));

      await user.click(await screen.findByText('End session'));

      expect(await screen.findByRole('alertdialog')).toBeDefined();
    });

    test('the inline "New conversation" affordance is gone — switching an agent in an open pane is the only way to mint one', async () => {
      renderSidebar();

      await screen.findByText('api refactor');
      expect(screen.queryByLabelText('New conversation in this session')).toBeNull();
      fireEvent.contextMenu(screen.getByText('api refactor'));
      expect(screen.queryByText('New conversation')).toBeNull();
    });
  });

  describe('conversation close', () => {
    test('right-click "Close conversation" DELETEs the session-scoped route and refetches on success', async () => {
      mockDel.mockResolvedValue(undefined);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));
      const fetchesBefore = mockFetchWithAuth.mock.calls.length;
      fireEvent.contextMenu(await screen.findByText('Researcher — First chat'));
      await user.click(await screen.findByText('Close conversation'));

      await waitFor(() =>
        expect(mockDel).toHaveBeenCalledWith('/api/agent-workspaces/ses-1/conversations/conv-1'),
      );
      // Instant sidebar freshness, same as the session row's other mutating actions.
      await waitFor(() => expect(mockFetchWithAuth.mock.calls.length).toBeGreaterThan(fetchesBefore));
    });

    test('the 3-dots dropdown "Close conversation" drives the same DELETE', async () => {
      mockDel.mockResolvedValue(undefined);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));
      // Two conversations render — each gets its own "Conversation actions"
      // trigger, so scope to "First chat"'s own row.
      const firstChatRow = (await screen.findByText('Researcher — First chat')).closest(
        '[data-slot="context-menu-trigger"]',
      ) as HTMLElement;
      await user.click(within(firstChatRow).getByLabelText('Conversation actions'));
      await user.click(await screen.findByText('Close conversation'));

      await waitFor(() =>
        expect(mockDel).toHaveBeenCalledWith('/api/agent-workspaces/ses-1/conversations/conv-1'),
      );
    });

    /**
     * REPLACES the 409 fallback. The server stopped refusing the last close in
     * the node-tree cutover, so the `last_conversation` branch this used to
     * exercise was unreachable code — the DELETE simply succeeded and left the
     * workspace holding nothing. The decision is `decideClosePane`'s now, taken
     * BEFORE anything is sent, which is also what stops these two affordances
     * disagreeing: the sidebar row used to call `closePane` directly and could
     * empty a tree the pane's own close button refuses to.
     */
    test("closing the last PLACED row raises the end-session confirm, and sends nothing", async () => {
      respondWithSessions([
        {
          ...SESSION,
          rev: 1,
          nodes: [treeRoot, chatNode('n1', WS, 0, 'conv-1')],
          conversations: [{ conversationId: 'conv-1', title: 'First chat', agentPageId: 'agent-1' }],
        },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));
      fireEvent.contextMenu(await screen.findByText('Researcher — First chat'));
      // "Close pane", not "Close conversation": the row is PLACED, so its menu
      // names the node it holds.
      await user.click(await screen.findByText('Close pane'));

      expect(await screen.findByRole('alertdialog')).toBeDefined();
      // Nothing written and nothing requested — the confirm is the whole act,
      // and `mockDel` never rejected to produce it.
      expect(mockDel).not.toHaveBeenCalled();
      expect(
        mockFetchWithAuth.mock.calls.some(
          ([url, init]) => typeof url === 'string' && url.includes('/nodes') && init?.method === 'POST',
        ),
      ).toBe(false);
    });

    test('closing a NON-last placed row drops its node and raises no dialog', async () => {
      respondWithSessions([
        { ...SESSION, rev: 1, nodes: [treeRoot, chatNode('n1', WS, 0, 'conv-1'), chatNode('n2', WS, 1, 'conv-2')] },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));
      fireEvent.contextMenu(await screen.findByText('Researcher — First chat'));
      await user.click(await screen.findByText('Close pane'));

      await waitFor(() =>
        expect(
          mockFetchWithAuth.mock.calls.some(
            ([url, init]) =>
              typeof url === 'string' &&
              url.includes('/nodes') &&
              init?.method === 'POST' &&
              JSON.parse(init.body as string).drop.includes('n1'),
          ),
        ).toBe(true),
      );
      expect(screen.queryByRole('alertdialog')).toBeNull();
      // And no second writer for the same removal — the DELETE is gone.
      expect(mockDel).not.toHaveBeenCalled();
    });

    test('a non-409 failure shows an error toast, not the end-session dialog', async () => {
      mockDel.mockRejectedValue(new ApiRequestError('boom', 500));
      const user = userEvent.setup();
      renderSidebar();

      await user.click(await screen.findByLabelText(/expand api refactor/i));
      fireEvent.contextMenu(await screen.findByText('Researcher — First chat'));
      await user.click(await screen.findByText('Close conversation'));

      await waitFor(() => expect(mockDel).toHaveBeenCalled());
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
  });

  describe('drive mode + the caller\'s global-assistant sessions (review #2325)', () => {
    /**
     * Three parents up, not the `global mode` describe's two: label span →
     * header-row span → header-row div (`SessionGroupHeader`'s own root, which
     * is enough to scope a click on its "+") → the actual GROUP div
     * (`<div key={group.driveId}>`), which is what's needed here to also
     * assert on sibling `SessionRow`s inside the same group.
     */
    const groupContainer = (headerText: string) =>
      screen.getByText(headerText).parentElement?.parentElement?.parentElement as HTMLElement;

    test('a null-driveId session renders under its own "Global Assistant" header, separate from the drive\'s own (headerless) sessions', async () => {
      respondWithSessions([
        SESSION,
        {
          ...SESSION,
          sessionId: 'ses-g',
          driveId: null,
          name: 'assistant session',
          conversations: [{ conversationId: 'conv-g', title: 'Thread', agentPageId: null }],
        },
      ]);
      renderSidebar();

      expect(await screen.findByText('api refactor')).toBeDefined();
      expect(await screen.findByText('assistant session')).toBeDefined();
      // The drive's own group stays headerless (unchanged from before this
      // session type existed) — only the Assistant group gets a header.
      expect(screen.queryAllByText('Global Assistant')).toHaveLength(1);
      expect(within(groupContainer('Global Assistant')).getByText('assistant session')).toBeDefined();
      expect(within(groupContainer('Global Assistant')).queryByText('api refactor')).toBeNull();
    });

    test('given only drive-scoped sessions, does NOT render an empty "Global Assistant" group — it would collide with the palette\'s unrelated "Global Assistant" agent-picker entry', async () => {
      // Regression pin for the review round where this group rendered
      // unconditionally (mirroring global mode's `canSpawn` escape hatch) and
      // broke two unrelated pre-existing tests via a duplicate-text collision:
      // the new-session palette's "Global Assistant" agent choice, and the
      // "falls back to Global Assistant for a null agentPageId" conversation
      // label. Both name the SAME agent-picker concept, not this session-scope
      // group, so the group must earn its place on screen only when relevant.
      renderSidebar();

      await screen.findByText('api refactor');
      expect(screen.queryByText('Global Assistant')).toBeNull();
    });

    test('labels a global session\'s conversation with an OUT-OF-DRIVE agent\'s real name, not the generic fallback (review: Codex P2 on #2325)', async () => {
      // Before this fix, `usePageAgents(driveId)` filtered agent names down to
      // the CURRENT drive only, so a global session's conversation with an
      // agent from a different drive (a legitimate shape — a global session
      // may host any accessible agent) fell back to the generic "Agent" label
      // even though its real name was fetchable.
      mockUsePageAgents.mockImplementation((driveId?: string) => ({
        agentsByDrive: [
          { driveId: 'drive-1', driveName: 'Alpha', agentCount: 1, agents: [{ id: 'agent-1', title: 'Researcher', driveId: 'drive-1' }] },
          { driveId: 'drive-2', driveName: 'Beta', agentCount: 1, agents: [{ id: 'agent-2', title: 'Beta Agent', driveId: 'drive-2' }] },
        ].filter((entry) => driveId === undefined || entry.driveId === driveId),
        isLoading: false,
        isError: false,
        mutate: vi.fn(),
      }));
      respondWithSessions([
        SESSION,
        {
          ...SESSION,
          sessionId: 'ses-g',
          driveId: null,
          name: 'assistant session',
          conversations: [{ conversationId: 'conv-g', title: null, agentPageId: 'agent-2' }],
        },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('assistant session');
      await user.click(await screen.findByLabelText(/expand assistant session/i));

      expect(await screen.findByText('Beta Agent')).toBeDefined();
      expect(screen.queryByText('Agent')).toBeNull();
    });

    test('spawning from the Assistant group posts driveId: null, distinct from the drive palette\'s own "Global Assistant" agent pick', async () => {
      mockPost.mockResolvedValue({ session: { workspaceId: 'ses-a', sessionId: 'ses-a' }, conversationId: 'conv-a' });
      respondWithSessions([
        SESSION,
        {
          ...SESSION,
          sessionId: 'ses-g',
          driveId: null,
          name: 'assistant session',
          conversations: [],
        },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('assistant session');
      await user.click(within(groupContainer('Global Assistant')).getByRole('button', { name: /^New session/i }));

      const nameInput = await screen.findByPlaceholderText('Global Assistant');
      await user.type(nameInput, 'my assistant session{Enter}');

      await waitFor(() =>
        expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
          driveId: null,
                    agentPageId: null,
          name: 'my assistant session',
        }),
      );
    });
  });

  describe('global mode', () => {
    beforeEach(() => {
      mockUseParams.mockReturnValue({});
      mockUsePathname.mockReturnValue('/dashboard/agents');
      window.history.replaceState({}, '', '/dashboard/agents');
      useAgentSurfaceStore.setState({ driveId: null });
      // The roster — every drive the user can work in — is what makes a
      // drive's group appear at all, independent of whether it has a live
      // session. `useDriveStore` (not `agentsByDrive`) is the canonical source.
      useDriveStore.setState({ drives: [driveFixture('drive-1', 'Alpha')] });
    });

    /**
     * The group div wrapping a header row (name + inline "+") and its
     * sessions. The name lives in a `<span>` inside the header row now (not
     * the header row's own text), so it's two parents up: span → header row
     * → group.
     */
    const groupContainer = (headerText: string) =>
      screen.getByText(headerText).parentElement?.parentElement as HTMLElement;

    test('fetches every accessible session and groups them under a drive header', async () => {
      renderSidebar();

      expect(await screen.findByText('api refactor')).toBeDefined();
      expect(mockFetchWithAuth).toHaveBeenCalledWith('/api/agent-workspaces');
      // The drive name resolves through the roster, not the agents-by-drive fetch.
      expect(screen.getByText('Alpha')).toBeDefined();
    });

    test('lists every roster drive, not just ones with a live session', async () => {
      useDriveStore.setState({ drives: [driveFixture('drive-1', 'Alpha'), driveFixture('drive-2', 'Beta')] });
      respondWithSessions([]);
      renderSidebar();

      expect(await screen.findByText('Alpha')).toBeDefined();
      expect(screen.getByText('Beta')).toBeDefined();
      // Every roster drive gets its own inline spawn affordance, whether or
      // not it has a session — plus the Assistant group's own.
      expect(screen.getAllByRole('button', { name: /^New session/i })).toHaveLength(3);
    });

    test('excludes trashed drives from the roster, matching DriveSwitcher and the multi-drive agents API', async () => {
      // useDriveStore can legitimately hold trashed drives — useGlobalDriveSocket
      // refetches with includeTrash: true on drive events — so the roster must
      // filter them out itself rather than trusting the store's contents.
      useDriveStore.setState({
        drives: [driveFixture('drive-1', 'Alpha'), driveFixture('drive-2', 'Gamma', { isTrashed: true })],
      });
      respondWithSessions([]);
      renderSidebar();

      expect(await screen.findByText('Alpha')).toBeDefined();
      expect(screen.queryByText('Gamma')).toBeNull();
    });

    test('a trashed drive with a lingering session keeps it visible but offers no new-session spawn', async () => {
      // The trashed drive is excluded from the roster, so its lingering
      // session surfaces as an orphan group (session-groups.ts never drops a
      // session) — but that orphan group must not let an admin spawn a NEW
      // session into a drive that was explicitly excluded for being trashed.
      useDriveStore.setState({
        drives: [driveFixture('drive-1', 'Alpha'), driveFixture('drive-2', 'Gamma', { isTrashed: true })],
      });
      respondWithSessions([{ ...SESSION, sessionId: 'ses-trashed', driveId: 'drive-2', name: 'lingering session' }]);
      renderSidebar();

      await screen.findByText('lingering session');
      // The orphan header falls back to the raw id — the trash-filtered
      // roster has no name to offer for it.
      expect(within(groupContainer('drive-2')).queryByRole('button', { name: /^New session/i })).toBeNull();
      // An active roster drive is unaffected.
      expect(within(groupContainer('Alpha')).getByRole('button', { name: /^New session/i })).toBeDefined();
    });

    test('shows no roster groups when signed out — refusal-only, not a dead spawn chooser', () => {
      // The auth gate must cover the roster too: previously only the
      // Assistant group's visibility was tied to admin status, so a
      // signed-out visitor with drives in the persisted store would see
      // every roster drive's header and its inline "+" alongside the
      // refusal notice, opening onto an empty palette since usePageAgents
      // is disabled for them.
      mockUseAuth.mockReturnValue({ user: null, isLoading: false });
      useDriveStore.setState({ drives: [driveFixture('drive-1', 'Alpha')] });

      renderSidebar();

      expect(screen.getByText(/sign in to view your sessions/i)).toBeDefined();
      expect(screen.queryByText('Alpha')).toBeNull();
      expect(screen.queryByText('Global Assistant')).toBeNull();
      expect(screen.queryByRole('button', { name: /^New session/i })).toBeNull();
      // The roster/palette fetch (the one that would populate a dead spawn chooser) never
      // fires for a signed-out visitor; the shell's refused prefetches (orgs, favorites)
      // may still run — they answer 401 and surface the refusal notice above.
      const called = mockFetchWithAuth.mock.calls.map(([url]) => String(url));
      expect(called.some((url) => url.includes('page-agents'))).toBe(false);
    });

    test('spawning from a roster drive with zero sessions posts its driveId + the chosen agent + the typed name', async () => {
      mockPost.mockResolvedValue({ session: { workspaceId: 'ses-new', sessionId: 'ses-new' }, conversationId: 'conv-new' });
      respondWithSessions([]);
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('Alpha');
      await user.click(within(groupContainer('Alpha')).getByRole('button', { name: /^New session/i }));
      await user.click(await screen.findByText('Researcher'));

      const nameInput = await screen.findByPlaceholderText('Researcher');
      await user.type(nameInput, 'my session{Enter}');

      await waitFor(() =>
        expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
          driveId: 'drive-1',
                    agentPageId: 'agent-1',
          name: 'my session',
        }),
      );
      await waitFor(() => expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-new'));
      expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-new');
    });

    test('the Assistant group exists with zero sessions, and its "+" opens the same naming step (not an instant spawn)', async () => {
      // Sessions are always deliberately named now — the Assistant group's "+"
      // goes through the naming step too, even though there's no agent to
      // choose (the assistant is the counterpart).
      mockPost.mockResolvedValue({ session: { workspaceId: 'ses-a', sessionId: 'ses-a' }, conversationId: 'conv-a' });
      respondWithSessions([]);
      const user = userEvent.setup();
      renderSidebar();

      expect(await screen.findByText('Global Assistant')).toBeDefined();
      // Scoped: the roster's own drive group also renders its own inline "+"
      // now, so an unscoped query would be ambiguous.
      await user.click(within(groupContainer('Global Assistant')).getByRole('button', { name: /^New session/i }));

      const nameInput = await screen.findByPlaceholderText('Global Assistant');
      expect(nameInput).toHaveValue('');
      await user.type(nameInput, '{Enter}');

      await waitFor(() =>
        expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
          driveId: null,
                    agentPageId: null,
          name: '',
        }),
      );
      await waitFor(() => expect(useAgentSurfaceStore.getState().selectedSessionId).toBe('ses-a'));
      expect(useAgentSurfaceStore.getState().selectedConversationId).toBe('conv-a');
      expect(useAgentSurfaceStore.getState().selectedAgentId).toBeNull();
    });

    describe("the Assistant spawn offers the account default alongside explicit environments", () => {
      const HOME_ENV = { id: 'env-home', name: 'Home', status: 'running' as const, isHome: true };
      const spawned = { session: { workspaceId: 'ses-a', sessionId: 'ses-a' }, conversationId: 'conv-a' };

      beforeEach(() => {
        useDriveStore.setState({ drives: [driveFixture('drive-1', 'Home', { kind: 'HOME' })] });
      });

      test.each([
        { choice: 'Use assistant default', placement: { driveId: null } },
        { choice: 'in Home', placement: { driveId: 'drive-1', envId: 'env-home' } },
      ])('offers the assistant default and posts the placement for $choice', async ({ choice, placement }) => {
        mockPost.mockResolvedValue(spawned);
        respondWithSessions([], [{ id: 'env-1', name: 'scratch', status: 'none' }, HOME_ENV]);
        const user = userEvent.setup();
        renderSidebar();

        await screen.findByText('Global Assistant');
        await user.click(within(groupContainer('Global Assistant')).getByRole('button', { name: /^New session/i }));

        await screen.findByText('in Home');
        expect(mockFetchWithAuth).toHaveBeenCalledWith('/api/drives/drive-1/envs');
        const options = screen.getAllByRole('option').map((el) => el.textContent ?? '');
        expect(options.slice(0, 2)).toEqual(['Use assistant default', 'in Home']);

        await user.click(screen.getByText(choice));
        fireEvent.submit((await screen.findByPlaceholderText('Global Assistant')).closest('form')!);

        await waitFor(() =>
          expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
            ...placement,
            agentPageId: null,
            name: '',
          }),
        );
      });

      test("choosing New sandbox keeps today's global body — no drive, envId null", async () => {
        mockPost.mockResolvedValue(spawned);
        respondWithSessions([], [HOME_ENV]);
        const user = userEvent.setup();
        renderSidebar();

        await screen.findByText('Global Assistant');
        await user.click(within(groupContainer('Global Assistant')).getByRole('button', { name: /^New session/i }));
        await user.click(await screen.findByText('New sandbox'));
        fireEvent.submit((await screen.findByPlaceholderText('Global Assistant')).closest('form')!);

        await waitFor(() =>
          expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
            driveId: null,
            envId: null,
            agentPageId: null,
            name: '',
          }),
        );
      });

      test('given a plan that covers only Home, only Home can be picked', async () => {
        mockUsePageAgents.mockImplementation((driveId, options) => {
          const base = defaultPageAgents(driveId, options);
          return { ...base, agentsByDrive: base.agentsByDrive.map((group) => ({ ...group, sandboxHomeOnly: true })) };
        });
        respondWithSessions([], [{ id: 'env-1', name: 'scratch', status: 'none' }, HOME_ENV]);
        const user = userEvent.setup();
        renderSidebar();

        await screen.findByText('Global Assistant');
        await user.click(within(groupContainer('Global Assistant')).getByRole('button', { name: /^New session/i }));
        const option = async (text: string) => (await screen.findByText(text)).closest('[role="option"]')!;
        expect((await option('in Home')).getAttribute('aria-disabled')).toBe('false');
        for (const refused of [await option('New sandbox'), await option('in scratch')]) {
          expect(refused.getAttribute('aria-disabled')).toBe('true');
          expect(refused.textContent).toContain('Pro');
        }
      });

      test('a Home drive with no envs yet skips the question and OMITS envId, so the server mints and uses Home', async () => {
        mockPost.mockResolvedValue(spawned);
        respondWithSessions([], []);
        const user = userEvent.setup();
        renderSidebar();

        await screen.findByText('Global Assistant');
        await user.click(within(groupContainer('Global Assistant')).getByRole('button', { name: /^New session/i }));
        fireEvent.submit((await screen.findByPlaceholderText('Global Assistant')).closest('form')!);

        await waitFor(() =>
          expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', { driveId: null, agentPageId: null, name: '' }),
        );
      });

      test("a failed Home env listing does not strand the spawn: it goes on to naming and OMITS envId for the server's Home default", async () => {
        mockPost.mockResolvedValue(spawned);
        respondWithSessions([], [HOME_ENV], () => true);
        const user = userEvent.setup();
        renderSidebar();

        await screen.findByText('Global Assistant');
        await user.click(within(groupContainer('Global Assistant')).getByRole('button', { name: /^New session/i }));
        fireEvent.submit((await screen.findByPlaceholderText('Global Assistant')).closest('form')!);

        await waitFor(() =>
          expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', { driveId: null, agentPageId: null, name: '' }),
        );
      });
    });

    test('the Assistant group sorts first even when a drive session arrives before it in the fetch', async () => {
      // Assistant first because it's the user's own — not because
      // `showEmptyAssistantGroup` happened to seed the Map before this drive
      // session was iterated. Here there's no empty-group seed at all: an
      // assistant session is already present, ahead of the map-insertion-order
      // bug this pins.
      respondWithSessions([
        SESSION,
        {
          ...SESSION,
          sessionId: 'ses-g',
          driveId: null,
          name: 'assistant session',
          conversations: [{ conversationId: 'conv-g', title: 'Thread', agentPageId: null }],
        },
      ]);
      renderSidebar();

      await screen.findByText('api refactor');
      const headers = screen.getAllByText(/^(Alpha|Global Assistant)$/);
      expect(headers.map((el) => el.textContent)).toEqual(['Global Assistant', 'Alpha']);
    });
  });

  describe('session search', () => {
    test('replaces the old static "Agent Sessions" label with a search box, and its "+" still opens the new-session flow', async () => {
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('api refactor');
      expect(screen.queryByText('Agent Sessions')).toBeNull();

      await user.click(screen.getByLabelText('New session'));
      // Same agent palette the pre-existing "new session" tests assert on —
      // confirms the "+" next to the search box still drives the real flow.
      expect(await screen.findByText('Researcher')).toBeDefined();
    });

    test('typing filters the drive\'s sessions by name, and clearing the query restores the rest', async () => {
      // Override BOTH ids. `sessionId` is only the rolling-deploy compat twin;
      // the sidebar keys rows on the canonical `workspaceId`, so overriding
      // the twin alone gave two rows keyed `ses-1` — React warned about the
      // duplicate key and this "two sessions" test was really rendering one
      // session twice.
      respondWithSessions([
        SESSION,
        { ...SESSION, workspaceId: 'ses-2', sessionId: 'ses-2', name: 'design review' },
      ]);
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('api refactor');
      expect(screen.getByText('design review')).toBeDefined();

      const search = screen.getByPlaceholderText('Search sessions…');
      await user.type(search, 'design');

      expect(screen.queryByText('api refactor')).toBeNull();
      expect(screen.getByText('design review')).toBeDefined();

      await user.clear(search);
      expect(await screen.findByText('api refactor')).toBeDefined();
    });

    test('a query with no matches shows a distinct notice, not the empty-drive one', async () => {
      const user = userEvent.setup();
      renderSidebar();

      await screen.findByText('api refactor');
      await user.type(screen.getByPlaceholderText('Search sessions…'), 'zzz-nope');

      expect(await screen.findByText('No sessions match your search')).toBeDefined();
      expect(screen.queryByText(/no sessions in this drive/i)).toBeNull();
    });

    describe('resolveListNotice', () => {
      // Unit-level, not through the full SWR + component stack: getting a real
      // `hasError` while `sessions` is still non-empty means forcing an SWR
      // background revalidation to actually fail (the 20s refreshInterval, or
      // a mutate()), which an integration test can't trigger deterministically
      // without fake timers fighting userEvent's own. Calling the (exported)
      // helper directly pins the exact branch logic instead.
      const baseArgs = {
        authLoading: false,
        isAuthenticated: true,
        hasError: false,
        isLoading: false,
        isDataEmpty: false,
        isResultEmpty: false,
        emptyTitle: 'No sessions yet',
        onRetry: vi.fn(),
      };

      test('given not authenticated, shows the sign-in notice regardless of other state', () => {
        render(
          <>
            {resolveListNotice({
              ...baseArgs,
              isAuthenticated: false,
              hasError: true,
              isDataEmpty: true,
              isResultEmpty: true,
            })}
          </>,
        );

        expect(screen.getByText(/sign in to view your sessions/i)).toBeDefined();
        expect(screen.queryByText(/failed to load sessions/i)).toBeNull();
      });

      test('a background refresh failure on cached sessions shows the no-match notice, not "Failed to load sessions"', () => {
        // Regression pin for the isDataEmpty/isResultEmpty split: hasError can
        // be true (a background refresh failing) while sessions is still the
        // last-known-good, non-empty cache (isDataEmpty stays false) — the
        // error branch must be skipped in favor of the search-driven notice.
        render(
          <>
            {resolveListNotice({
              ...baseArgs,
              hasError: true,
              isDataEmpty: false,
              isResultEmpty: true,
              emptyTitle: 'No sessions match your search',
            })}
          </>,
        );

        expect(screen.getByText('No sessions match your search')).toBeDefined();
        expect(screen.queryByText(/failed to load sessions/i)).toBeNull();
      });

      test('a failed load with nothing cached still shows "Failed to load sessions"', () => {
        render(
          <>
            {resolveListNotice({
              ...baseArgs,
              hasError: true,
              isDataEmpty: true,
              isResultEmpty: true,
            })}
          </>,
        );

        expect(screen.getByText(/failed to load sessions/i)).toBeDefined();
      });
    });

    describe('global mode', () => {
      beforeEach(() => {
        mockUseParams.mockReturnValue({});
        mockUsePathname.mockReturnValue('/dashboard/agents');
        window.history.replaceState({}, '', '/dashboard/agents');
        useAgentSurfaceStore.setState({ driveId: null });
        useDriveStore.setState({ drives: [driveFixture('drive-1', 'Alpha')] });
      });

      test('a search+"+" row sits above the per-drive groups, and its "+" opens Create a new drive — not a session', async () => {
        const user = userEvent.setup();
        renderSidebar();

        await screen.findByText('Alpha');
        await user.click(screen.getByLabelText('New drive'));

        expect(await screen.findByText('Create a new drive')).toBeDefined();
        // Distinct from the roster groups' own per-drive spawn affordance.
        expect(mockPost).not.toHaveBeenCalled();
      });

      test('searching hides every drive group with no matching sessions, across the whole roster', async () => {
        const user = userEvent.setup();
        renderSidebar();

        await screen.findByText('Alpha');
        await user.type(screen.getByPlaceholderText('Search sessions…'), 'zzz-nope');

        expect(screen.queryByText('Alpha')).toBeNull();
        expect(screen.queryByText('Global Assistant')).toBeNull();
        expect(await screen.findByText('No sessions match your search')).toBeDefined();
      });
    });
  });
  /**
   * ENVIRONMENTS — a drive's persistent, named machines.
   *
   * The three invariants that make the surface honest:
   *  - an environment renders EVEN WITH NO SESSIONS (it is infrastructure the
   *    drive pays for, not a container that appears when used),
   *  - a session carrying `envId` renders INSIDE its environment rather than
   *    beside it, because that field says which filesystem it sees,
   *  - management is drive OWNER/ADMIN, so a plain member gets no affordances
   *    at all rather than affordances that refuse.
   */
  describe('environments', () => {
    const envSession = (workspaceId: string, envId: string | null, name: string): SessionFixture => ({
      workspaceId,
      sessionId: workspaceId,
      driveId: 'drive-1',
      envId,
      name,
      sandboxStatus: 'running',
      conversations: [],
      shells: [],
    });

    beforeEach(() => {
      useDriveStore.setState({ drives: [driveFixture('drive-1', 'Alpha')] });
    });

    describe('previous sessions (single-sandbox migration)', () => {
      const HOME_ENV = { id: 'env-home', name: 'Home', status: 'running' as const, isHome: true, createdAt: '2026-11-01T00:00:00.000Z' };
      const old = (workspaceId: string, name: string): SessionFixture => ({ ...envSession(workspaceId, null, name), createdAt: '2026-10-01T00:00:00.000Z' });

      test('in a drive with a Home env, lists the ephemeral sessions from before Home under "Previous sessions"; a later ephemeral one stays put', async () => {
        respondWithSessions(
          [old('ses-old-1', 'stale one'), old('ses-old-2', 'stale two'), { ...envSession('ses-new', null, 'chosen sandbox'), createdAt: '2026-11-02T00:00:00.000Z' }],
          [HOME_ENV],
        );
        renderSidebar();

        const previous = await screen.findByTestId('sidebar-previous-sessions-drive-1');
        expect(within(previous).getByText('Previous sessions')).toBeDefined();
        expect(within(previous).getByText('stale one')).toBeDefined();
        expect(within(previous).getByText('stale two')).toBeDefined();
        expect(within(previous).queryByText('chosen sandbox')).toBeNull();
        expect(screen.getByText('chosen sandbox')).toBeDefined();
      });

      test('a drive with no Home env has no "Previous sessions" section — its ephemeral sessions are just sessions', async () => {
        respondWithSessions([old('ses-old-1', 'stale one')], [{ id: 'env-1', name: 'staging', status: 'none' }]);
        renderSidebar();

        expect(await screen.findByText('stale one')).toBeDefined();
        expect(screen.queryByText('Previous sessions')).toBeNull();
      });

      test('"End all" confirms that their files will be lost, then ends EACH previous session through the same DELETE the row uses, and refetches', async () => {
        mockDel.mockResolvedValue(undefined);
        respondWithSessions([old('ses-old-1', 'stale one'), old('ses-old-2', 'stale two')], [HOME_ENV]);
        const user = userEvent.setup();
        renderSidebar();

        const previous = await screen.findByTestId('sidebar-previous-sessions-drive-1');
        await user.click(within(previous).getByRole('button', { name: 'End all previous sessions' }));
        const dialog = await screen.findByRole('alertdialog');
        expect(within(dialog).getByText(/files.*lost/i)).toBeDefined();
        const fetchesBefore = mockFetchWithAuth.mock.calls.length;
        await user.click(within(dialog).getByRole('button', { name: 'End all' }));

        await waitFor(() => expect(mockDel).toHaveBeenCalledTimes(2));
        // Each is RELEASED first (its global threads move to Home rather than
        // re-provisioning the session's own Sprite when reopened), then ended.
        expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces/ses-old-1/release');
        expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces/ses-old-2/release');
        expect(mockDel).toHaveBeenCalledWith('/api/agent-workspaces/ses-old-1');
        expect(mockDel).toHaveBeenCalledWith('/api/agent-workspaces/ses-old-2');
        for (const id of ['ses-old-1', 'ses-old-2']) {
          const released = mockPost.mock.invocationCallOrder[mockPost.mock.calls.findIndex(([url]) => url === `/api/agent-workspaces/${id}/release`)];
          const ended = mockDel.mock.invocationCallOrder[mockDel.mock.calls.findIndex(([url]) => url === `/api/agent-workspaces/${id}`)];
          expect(released).toBeLessThan(ended);
        }
        await waitFor(() => expect(mockFetchWithAuth.mock.calls.length).toBeGreaterThan(fetchesBefore));
      });

      test('cancelling "End all" ends nothing', async () => {
        respondWithSessions([old('ses-old-1', 'stale one')], [HOME_ENV]);
        const user = userEvent.setup();
        renderSidebar();

        const previous = await screen.findByTestId('sidebar-previous-sessions-drive-1');
        await user.click(within(previous).getByRole('button', { name: 'End all previous sessions' }));
        await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));

        expect(mockDel).not.toHaveBeenCalled();
      });

      test('a failed end is reported, and the listing is refetched so the survivors come back', async () => {
        mockDel.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(undefined);
        respondWithSessions([old('ses-old-1', 'stale one'), old('ses-old-2', 'stale two')], [HOME_ENV]);
        const user = userEvent.setup();
        renderSidebar();

        const previous = await screen.findByTestId('sidebar-previous-sessions-drive-1');
        await user.click(within(previous).getByRole('button', { name: 'End all previous sessions' }));
        await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'End all' }));

        await waitFor(() => expect(mockToastError).toHaveBeenCalled());
        expect(mockDel).toHaveBeenCalledTimes(2);
      });
    });

    test('renders an environment with no sessions in it — infrastructure does not disappear when idle', async () => {
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'none' }]);
      renderSidebar();

      expect(await screen.findByText('staging')).toBeDefined();
      expect(mockFetchWithAuth).toHaveBeenCalledWith('/api/drives/drive-1/envs');
      expect(screen.getByText('No sessions running in here')).toBeDefined();
    });

    test("nests an env-bound session under its environment and leaves a loose one at drive level", async () => {
      respondWithSessions(
        [envSession('ses-env', 'env-1', 'inside staging'), envSession('ses-loose', null, 'ephemeral one')],
        [{ id: 'env-1', name: 'staging', status: 'running' }],
      );
      renderSidebar();

      const envRow = await screen.findByTestId('sidebar-env-env-1');
      expect(within(envRow).getByText('inside staging')).toBeDefined();
      expect(within(envRow).queryByText('ephemeral one')).toBeNull();
      expect(screen.getByText('ephemeral one')).toBeDefined();
    });

    test("renders the environment's derived status as a dot, named for what the state is", async () => {
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'stopped' }]);
      renderSidebar();

      const envRow = await screen.findByTestId('sidebar-env-env-1');
      expect(within(envRow).getByLabelText('Environment stopped')).toBeDefined();
    });

    test('offers no environment management to a member who cannot administer the drive', async () => {
      const user = userEvent.setup();
      useDriveStore.setState({ drives: [driveFixture('drive-1', 'Alpha', { isOwned: false, role: 'MEMBER' })] });
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'none' }]);
      renderSidebar();

      // The environment itself is still visible — a member may spawn sessions
      // inside one, so hiding it would hide a capability they have.
      const envRow = await screen.findByTestId('sidebar-env-env-1');
      expect(within(envRow).getByText('staging')).toBeDefined();
      expect(within(envRow).queryByLabelText('Environment actions')).toBeNull();

      // Creating one is not offered anywhere either — not as a sidebar button
      // (there is no longer one for anybody) and not in the palette, which is
      // where the act moved to.
      await user.click(screen.getByLabelText('New session'));
      expect(await screen.findByText('Researcher')).toBeDefined();
      expect(screen.queryByText('New environment')).toBeNull();
    });

    /**
     * ENVIRONMENT CREATION LIVES IN THE PALETTE, NOT IN AN ICON BUTTON.
     *
     * The sidebar used to carry a `Boxes` button beside each "+". It is gone:
     * the selector that already offers environments as somewhere to run is
     * where making one belongs, and it is reachable from BOTH steps that talk
     * about them — the target step (which exists even in a drive with no
     * environments, where the env step never renders) and the env step (where
     * the environment just created is the answer to the question being asked).
     */
    test('no icon button creates an environment any more — the sidebar has none for an admin either', async () => {
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'none' }]);
      renderSidebar();

      await screen.findByTestId('sidebar-env-env-1');
      expect(screen.queryByLabelText('New environment')).toBeNull();
      expect(screen.queryByLabelText('New environment in Alpha')).toBeNull();
    });

    test('an admin creates one from the palette\'s target step, and lands back on that step with it offered', async () => {
      const user = userEvent.setup();
      respondWithSessions([], []);
      mockPost.mockResolvedValue({ env: { id: 'env-new', name: 'dev', driveId: 'drive-1', status: 'none' } });
      renderSidebar();

      await user.click(await screen.findByLabelText('New session'));
      await user.click(await screen.findByText('New environment'));
      await user.type(await screen.findByLabelText('Environment name'), 'dev');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));

      await waitFor(() =>
        expect(mockPost).toHaveBeenCalledWith('/api/drives/drive-1/envs', { name: 'dev' }),
      );
      // Said out loud: the palette covers the sidebar, so the new row appearing
      // there is no longer the confirmation it used to be.
      expect(mockToastSuccess).toHaveBeenCalledWith('Created “dev”');
      // Back on the target step — the session it came here to start is still
      // unstarted, and the environment now exists for the step that asks where.
      expect(await screen.findByText('Researcher')).toBeDefined();
    });

    test('creating from the environment step goes straight on to naming, with the new environment selected', async () => {
      const user = userEvent.setup();
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'running' }]);
      mockPost.mockResolvedValueOnce({ env: { id: 'env-new', name: 'dev', driveId: 'drive-1', status: 'none' } });
      mockPost.mockResolvedValueOnce({
        session: { workspaceId: 'ses-new', sessionId: 'ses-new' },
        conversationId: 'conv-new',
      });
      renderSidebar();

      await screen.findByTestId('sidebar-env-env-1');
      await user.click(screen.getByLabelText('New session'));
      await user.click(await screen.findByText('Researcher'));
      await user.click(await screen.findByText('New environment…'));
      await user.type(await screen.findByLabelText('Environment name'), 'dev');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));

      // No second trip through the environment step: what the user just made is
      // the answer to it.
      const nameInput = await screen.findByPlaceholderText('Researcher');
      fireEvent.submit(nameInput.closest('form')!);

      await waitFor(() =>
        expect(mockPost).toHaveBeenLastCalledWith('/api/agent-workspaces', {
          driveId: 'drive-1',
          envId: 'env-new',
          agentPageId: 'agent-1',
          name: '',
        }),
      );
    });

    /**
     * THE WINDOW BETWEEN CREATING ONE AND THE LISTING SAYING SO.
     *
     * `mutate(key)` alone is a revalidation, and while it is in flight the
     * cache still holds the listing from before — with `isLoading` false, since
     * that flags a first load and not a refresh. The step machine reads exactly
     * those two things, so for the width of that request it would answer "this
     * drive has no environments" about a drive that just got one, and spawn
     * ephemerally into it.
     *
     * The environments endpoint here never answers after the create, which is
     * that window held open: what the palette offers next can only have come
     * from the cache write.
     */
    test('the environment created from the target step is offered before the listing catches up', async () => {
      const user = userEvent.setup();
      respondWithSessions([], []);
      let envsHang = false;
      const listing = mockFetchWithAuth.getMockImplementation()!;
      mockFetchWithAuth.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (typeof url === 'string' && url.includes('/envs') && envsHang) return new Promise<never>(() => {});
        return listing(url, init);
      });
      mockPost.mockResolvedValue({ env: { id: 'env-new', name: 'dev', driveId: 'drive-1', status: 'none' } });
      renderSidebar();

      await user.click(await screen.findByLabelText('New session'));
      await user.click(await screen.findByText('New environment'));
      envsHang = true;
      await user.type(await screen.findByLabelText('Environment name'), 'dev');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));

      // Back on the target step. Picking an agent now must reach the question
      // "where should it run?" — not skip it as though the drive had none.
      await user.click(await screen.findByText('Researcher'));
      expect(await screen.findByText('in dev')).toBeDefined();
    });

    test('making a new environment from a row-opened flow asks again rather than using the row\'s', async () => {
      const user = userEvent.setup();
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'running' }]);
      // The listing never catches up after the create — the same held-open
      // window the target-step test uses, so the new environment can only be
      // here via the cache write rather than a revalidation that happened to
      // win.
      let envsHang = false;
      const listing = mockFetchWithAuth.getMockImplementation()!;
      mockFetchWithAuth.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (typeof url === 'string' && url.includes('/envs') && envsHang) return new Promise<never>(() => {});
        return listing(url, init);
      });
      mockPost.mockResolvedValue({ env: { id: 'env-new', name: 'dev', driveId: 'drive-1', status: 'none' } });
      renderSidebar();

      // Opened from staging's "+", which pre-answers "where should it run?".
      const envRow = await screen.findByTestId('sidebar-env-env-1');
      await user.click(within(envRow).getByLabelText('New session in staging'));
      envsHang = true;
      // Then the user makes a DIFFERENT environment — a newer intent than the
      // row's, which must not be silently overruled by it.
      await user.click(await screen.findByText('New environment'));
      await user.type(await screen.findByLabelText('Environment name'), 'dev');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));

      await user.click(await screen.findByText('Researcher'));

      // Asked once, with both to choose between — rather than spawning into
      // staging as though the last minute had not happened.
      expect(await screen.findByText('in dev')).toBeDefined();
      expect(screen.getByText('in staging')).toBeDefined();
    });

    test('the create step registers with the editing store, as the dialog it replaced did', async () => {
      const user = userEvent.setup();
      respondWithSessions([], []);
      renderSidebar();

      await user.click(await screen.findByLabelText('New session'));
      expect(useEditingStore.getState().isAnyActive()).toBe(false);

      await user.click(await screen.findByText('New environment'));

      // Registered while the form is up: a background revalidation or an auth
      // refresh landing mid-type must not tear down what is being named.
      await screen.findByLabelText('Environment name');
      expect(useEditingStore.getState().isAnyActive()).toBe(true);

      // And released when it closes, rather than leaving the app thinking
      // someone is forever typing.
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(useEditingStore.getState().isAnyActive()).toBe(false);
    });

    /**
     * A CREATE THAT LANDS AFTER ITS FLOW IS GONE.
     *
     * The POST is a round trip, and Escape closes the palette while it is still
     * out. Whatever the user opens next is a different flow with its own
     * answers — so the late continuation must not write into it: not select the
     * environment it made, not drop the row preset the new flow carries, not
     * close a step being typed in.
     */
    test('a create that resolves after its flow closed does not touch the flow that replaced it', async () => {
      const user = userEvent.setup();
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'running' }]);
      let resolveCreate: ((value: unknown) => void) | undefined;
      mockPost.mockImplementationOnce(() => new Promise((resolve) => { resolveCreate = resolve; }));
      renderSidebar();

      // Flow A: start creating an environment from the target step…
      await screen.findByTestId('sidebar-env-env-1');
      await user.click(screen.getByLabelText('New session'));
      await user.click(await screen.findByText('New environment'));
      await user.type(await screen.findByLabelText('Environment name'), 'dev');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));

      // …then abandon it while the POST is still out.
      await user.keyboard('{Escape}');

      // Flow B: opened from staging's "+", which pre-answers where it runs.
      const envRow = await screen.findByTestId('sidebar-env-env-1');
      await user.click(within(envRow).getByLabelText('New session in staging'));

      // Flow A's answer lands now.
      mockPost.mockResolvedValue({
        session: { workspaceId: 'ses-new', sessionId: 'ses-new' },
        conversationId: 'conv-new',
      });
      await act(async () => {
        resolveCreate?.({ env: { id: 'env-new', name: 'dev', driveId: 'drive-1', status: 'none' } });
      });

      // Flow B is untouched: still bound to staging, still going straight to
      // naming rather than being asked again.
      await user.click(await screen.findByText('Researcher'));
      const nameInput = await screen.findByPlaceholderText('Researcher');
      fireEvent.submit(nameInput.closest('form')!);

      await waitFor(() =>
        expect(mockPost).toHaveBeenLastCalledWith('/api/agent-workspaces', {
          driveId: 'drive-1',
          envId: 'env-1',
          agentPageId: 'agent-1',
          name: '',
        }),
      );
    });

    /**
     * TWO CREATES IN FLIGHT AT ONCE.
     *
     * `creatingEnv` is what holds this form closed while its POST is out, and
     * the request that settles is not necessarily the one on screen: abandon a
     * create, start another, and the FIRST landing would re-enable the form
     * over a POST still in flight — a second, non-idempotent create one
     * keystroke away.
     */
    test('an abandoned create landing later does not re-enable the form over a live request', async () => {
      const user = userEvent.setup();
      respondWithSessions([], []);
      let resolveFirst: ((value: unknown) => void) | undefined;
      mockPost.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
      mockPost.mockImplementationOnce(() => new Promise(() => {}));
      renderSidebar();

      // Attempt A, abandoned while its POST is still out.
      await user.click(await screen.findByLabelText('New session'));
      await user.click(await screen.findByText('New environment'));
      await user.type(await screen.findByLabelText('Environment name'), 'a');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));
      await user.keyboard('{Escape}');

      // Attempt B, still in flight.
      await user.click(await screen.findByLabelText('New session'));
      await user.click(await screen.findByText('New environment'));
      await user.type(await screen.findByLabelText('Environment name'), 'b');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));
      expect(screen.getByRole('button', { name: 'Creating…' })).toBeDefined();

      // A lands now.
      await act(async () => {
        resolveFirst?.({ env: { id: 'env-a', name: 'a', driveId: 'drive-1', status: 'none' } });
      });

      // B's request is still out, so B's form stays closed.
      expect(screen.getByRole('button', { name: 'Creating…' })).toBeDefined();
      expect(screen.queryByRole('button', { name: 'Create environment' })).toBeNull();
    });

    test('a name already taken keeps the create step open with what was typed', async () => {
      const user = userEvent.setup();
      respondWithSessions([], []);
      mockPost.mockRejectedValueOnce(
        new ApiRequestError('An environment with this name already exists', 409, {}),
      );
      renderSidebar();

      await user.click(await screen.findByLabelText('New session'));
      await user.click(await screen.findByText('New environment'));
      await user.type(await screen.findByLabelText('Environment name'), 'dev');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));

      await waitFor(() => expect(mockPost).toHaveBeenCalled());
      // Still the create step, still holding the name — the one refusal
      // retyping can actually fix.
      expect((await screen.findByLabelText('Environment name') as HTMLInputElement).value).toBe('dev');
    });

    /**
     * THE QUICK-CREATE HOTKEY MEANS THIS SURFACE'S "NEW".
     *
     * Elsewhere `Alt+N` opens the page-type palette. On the Agents routes "new"
     * is a session — or the environment to run one in, which the spawn palette
     * now offers — so the sidebar answers the binding and
     * `QuickCreatePalette` stands down (its own guard, tested at its own site).
     */
    test('the quick-create hotkey opens the spawn palette on a drive-scoped agents route', async () => {
      respondWithSessions([], []);
      renderSidebar();

      await screen.findByLabelText('New session');
      fireEvent.keyDown(document, { key: 'Dead', code: 'KeyN', altKey: true });

      expect(await screen.findByText('Researcher')).toBeDefined();
    });

    test('on the global console the hotkey asks which drive, then goes on into the same palette', async () => {
      const user = userEvent.setup();
      mockUseParams.mockReturnValue({});
      mockUsePathname.mockReturnValue('/dashboard/agents');
      respondWithSessions([], []);
      renderSidebar();

      await screen.findByLabelText('Search sessions');
      fireEvent.keyDown(document, { key: 'Dead', code: 'KeyN', altKey: true });

      // Not the New Drive dialog: creating a drive is a different act, and it
      // never reaches a session or an environment.
      const picker = await screen.findByRole('dialog', { name: 'Choose a destination' });
      expect(within(picker).getByText('Global Assistant')).toBeDefined();

      await user.click(within(picker).getByText('Alpha'));
      expect(await screen.findByText('Researcher')).toBeDefined();
    });

    test('a trashed drive is offered nothing new — not by the hotkey, and not by the header', async () => {
      useDriveStore.setState({ drives: [driveFixture('drive-1', 'Alpha', { isTrashed: true })] });
      respondWithSessions([], []);
      renderSidebar();

      await screen.findByLabelText('Search sessions');
      expect(screen.queryByLabelText('New session')).toBeNull();

      fireEvent.keyDown(document, { key: 'Dead', code: 'KeyN', altKey: true });

      // And it does not fall through to drive creation, which would answer a
      // question nobody asked.
      expect(screen.queryByText('Researcher')).toBeNull();
      expect(screen.queryByText('Global Assistant')).toBeNull();
    });

    test('the environment row\'s "+" spawns INSIDE it — the row already answered where', async () => {
      const user = userEvent.setup();
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'running' }]);
      mockPost.mockResolvedValue({
        session: { workspaceId: 'ses-new', sessionId: 'ses-new' },
        conversationId: 'conv-new',
      });
      renderSidebar();

      const envRow = await screen.findByTestId('sidebar-env-env-1');
      await user.click(within(envRow).getByLabelText('New session in staging'));
      await user.click(await screen.findByText('Researcher'));

      // Straight to naming: the environment step is not asked a question the
      // row already answered.
      const nameInput = await screen.findByPlaceholderText('Researcher');
      expect(screen.queryByText('New sandbox')).toBeNull();
      fireEvent.submit(nameInput.closest('form')!);

      await waitFor(() =>
        expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
          driveId: 'drive-1',
          envId: 'env-1',
          agentPageId: 'agent-1',
          name: '',
        }),
      );
    });

    test('the Home env offers Rename and Rebuild but never Delete — Home is wiped, not removed', async () => {
      const user = userEvent.setup();
      respondWithSessions([], [{ id: 'env-1', name: 'Home', status: 'running', isHome: true }]);
      renderSidebar();

      const envRow = await screen.findByTestId('sidebar-env-env-1');
      await user.click(within(envRow).getByLabelText('Environment actions'));
      expect(await screen.findByText('Rebuild to blank')).toBeDefined();
      expect(screen.getByText('Rename')).toBeDefined();
      expect(screen.queryByText('Delete environment')).toBeNull();
    });

    test('deleting refuses first, then escalates to the forced delete only after the server says sessions are live', async () => {
      const user = userEvent.setup();
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'running' }]);
      mockDel.mockRejectedValueOnce(
        new ApiRequestError('Sessions are still running in this environment', 409, {
          reason: 'live_sessions',
          liveSessionCount: 2,
        }),
      );
      mockDel.mockResolvedValueOnce({ deleted: true });
      renderSidebar();

      const envRow = await screen.findByTestId('sidebar-env-env-1');
      await user.click(within(envRow).getByLabelText('Environment actions'));
      await user.click(await screen.findByText('Delete environment'));
      // The first press never carries ?force= — that is the whole guard.
      await user.click(await screen.findByRole('button', { name: 'Delete environment' }));
      await waitFor(() => expect(mockDel).toHaveBeenCalledWith('/api/drives/drive-1/envs/env-1'));

      // The refusal escalates in place, naming both halves of what force does.
      expect(await screen.findByText(/2 sessions are still running/)).toBeDefined();
      expect(screen.getByText(/destroys the shared filesystem/)).toBeDefined();
      await user.click(screen.getByRole('button', { name: 'End sessions and delete' }));
      await waitFor(() =>
        expect(mockDel).toHaveBeenCalledWith('/api/drives/drive-1/envs/env-1?force=true'),
      );
    });

    test('the rebuild confirm says the environment comes back blank before it POSTs', async () => {
      const user = userEvent.setup();
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'running' }]);
      mockPost.mockResolvedValue({ rebuilt: true });
      renderSidebar();

      const envRow = await screen.findByTestId('sidebar-env-env-1');
      await user.click(within(envRow).getByLabelText('Environment actions'));
      await user.click(await screen.findByText('Rebuild to blank'));

      expect(await screen.findByText(/comes back BLANK/)).toBeDefined();
      expect(mockPost).not.toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: 'Rebuild to blank' }));
      await waitFor(() =>
        expect(mockPost).toHaveBeenCalledWith('/api/drives/drive-1/envs/env-1/rebuild'),
      );
    });

    test('renaming PATCHes the name and nothing else — there is no kind to change', async () => {
      const user = userEvent.setup();
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'none' }]);
      mockPatch.mockResolvedValue({ env: { id: 'env-1', name: 'prod-mirror' } });
      renderSidebar();

      const envRow = await screen.findByTestId('sidebar-env-env-1');
      await user.click(within(envRow).getByLabelText('Environment actions'));
      await user.click(await screen.findByText('Rename'));

      const input = await screen.findByLabelText('Name');
      await user.clear(input);
      await user.type(input, 'prod-mirror');
      await user.click(screen.getByRole('button', { name: 'Rename' }));

      await waitFor(() =>
        expect(mockPatch).toHaveBeenCalledWith('/api/drives/drive-1/envs/env-1', { name: 'prod-mirror' }),
      );
    });

    test('rebuilding re-reads the SESSIONS listing too — an env-bound session\'s status is the environment\'s', async () => {
      const user = userEvent.setup();
      respondWithSessions(
        [envSession('ses-env', 'env-1', 'inside staging')],
        [{ id: 'env-1', name: 'staging', status: 'running' }],
      );
      mockPost.mockResolvedValue({ rebuilt: true });
      renderSidebar();

      const envRow = await screen.findByTestId('sidebar-env-env-1');
      const sessionReadsBefore = mockFetchWithAuth.mock.calls.filter(
        ([url]) => url === '/api/agent-workspaces?driveId=drive-1',
      ).length;

      await user.click(within(envRow).getByLabelText('Environment actions'));
      await user.click(await screen.findByText('Rebuild to blank'));
      await user.click(screen.getByRole('button', { name: 'Rebuild to blank' }));
      await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/api/drives/drive-1/envs/env-1/rebuild'));

      // Rebuild replaces the environment's machine, and an env-bound session
      // reads its `sandboxStatus` off the ENVIRONMENT's row — so leaving the
      // sessions listing alone would leave every row inside claiming 'running'
      // against a machine that no longer exists.
      await waitFor(() =>
        expect(
          mockFetchWithAuth.mock.calls.filter(([url]) => url === '/api/agent-workspaces?driveId=drive-1').length,
        ).toBeGreaterThan(sessionReadsBefore),
      );
    });

    test('a revalidation while the rename dialog is open does not overwrite what the user typed', async () => {
      const user = userEvent.setup();
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'none' }]);
      const swr = renderSidebarWithMutate();

      const envRow = await screen.findByTestId('sidebar-env-env-1');
      await user.click(within(envRow).getByLabelText('Environment actions'));
      await user.click(await screen.findByText('Rename'));

      const input = (await screen.findByLabelText('Name')) as HTMLInputElement;
      await user.clear(input);
      await user.type(input, 'half-typed');

      // The listing comes back with the environment renamed by someone else,
      // which moves the dialog's `initialName` under it. The seed is bound to
      // the OPEN transition, so the user's half-typed text survives.
      respondWithSessions([], [{ id: 'env-1', name: 'renamed-elsewhere', status: 'none' }]);
      await act(async () => {
        await swr.revalidate('/api/drives/drive-1/envs');
      });
      await waitFor(() => expect(screen.getByText('renamed-elsewhere')).toBeDefined());

      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('half-typed');
    });

    /**
     * THE SPAWN PALETTE'S ENVIRONMENT STEP.
     *
     * Every other spawn test in this file runs against a drive with NO
     * environments, which is exactly why the loading race below survived
     * review: `envs` is `[]` while the listing is in flight and `[]` when the
     * drive genuinely has none, and only a fixture WITH environments can tell
     * the two apart.
     */
    test('offers "in <env name>" targets with the ephemeral default leading, and carries the chosen envId into the POST', async () => {
      const user = userEvent.setup();
      respondWithSessions([], [
        { id: 'env-1', name: 'staging', status: 'running' },
        { id: 'env-2', name: 'dev', status: 'none' },
      ]);
      mockPost.mockResolvedValue({
        session: { workspaceId: 'ses-new', sessionId: 'ses-new' },
        conversationId: 'conv-new',
      });
      renderSidebar();

      await screen.findByTestId('sidebar-env-env-1');
      await user.click(screen.getByLabelText('New session'));
      await user.click(await screen.findByText('Researcher'));

      // The environment step, not the name step: the drive has environments.
      expect(await screen.findByText('in staging')).toBeDefined();
      expect(screen.getByText('in dev')).toBeDefined();
      // The ephemeral default leads — it is what every session was before
      // environments existed and what most still should be.
      const options = screen.getAllByRole('option').map((el) => el.textContent ?? '');
      expect(options[0]).toContain('New sandbox');

      await user.click(screen.getByText('in staging'));

      const nameInput = await screen.findByPlaceholderText('Researcher');
      await user.type(nameInput, 'work in staging');
      fireEvent.submit(nameInput.closest('form')!);

      await waitFor(() =>
        expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
          driveId: 'drive-1',
          envId: 'env-1',
          agentPageId: 'agent-1',
          name: 'work in staging',
        }),
      );
    });

    test('choosing the ephemeral default from the environment step posts envId null', async () => {
      const user = userEvent.setup();
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'running' }]);
      mockPost.mockResolvedValue({
        session: { workspaceId: 'ses-new', sessionId: 'ses-new' },
        conversationId: 'conv-new',
      });
      renderSidebar();

      await screen.findByTestId('sidebar-env-env-1');
      await user.click(screen.getByLabelText('New session'));
      await user.click(await screen.findByText('Researcher'));
      await user.click(await screen.findByText('New sandbox'));

      const nameInput = await screen.findByPlaceholderText('Researcher');
      fireEvent.submit(nameInput.closest('form')!);

      await waitFor(() =>
        expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
          driveId: 'drive-1',
          envId: null,
          agentPageId: 'agent-1',
          name: '',
        }),
      );
    });

    describe('Home is the default env (single-sandbox model)', () => {
      const HOME_ENV = { id: 'env-home', name: 'Home', status: 'running' as const, isHome: true };
      const spawned = { session: { workspaceId: 'ses-new', sessionId: 'ses-new' }, conversationId: 'conv-new' };

      test("in a drive with a Home env, an agent with no default of its own gets Home FIRST, tagged Default, then New sandbox — preselected, and picking it spawns into Home", async () => {
        const user = userEvent.setup();
        respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'running' }, HOME_ENV]);
        mockPost.mockResolvedValue(spawned);
        renderSidebar();

        await screen.findByTestId('sidebar-env-env-home');
        await user.click(screen.getByLabelText('New session'));
        await user.click(await screen.findByText('Researcher'));

        await screen.findByText('in Home');
        const options = screen.getAllByRole('option').map((el) => el.textContent ?? '');
        expect(options[0]).toContain('in Home');
        expect(options[0]).toContain('Default');
        expect(options[1]).toContain('New sandbox');
        expect(options[2]).toContain('in staging');
        // cmdk highlights the first rendered item, so this ordering IS the
        // preselection (see the palette's comment on why order decides it).

        await user.click(screen.getByText('in Home'));
        const nameInput = await screen.findByPlaceholderText('Researcher');
        fireEvent.submit(nameInput.closest('form')!);

        await waitFor(() =>
          expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
            driveId: 'drive-1',
            envId: 'env-home',
            agentPageId: 'agent-1',
            name: '',
          }),
        );
      });

      test('New sandbox stays an explicit choice beside Home, and posts envId null', async () => {
        const user = userEvent.setup();
        respondWithSessions([], [HOME_ENV]);
        mockPost.mockResolvedValue(spawned);
        renderSidebar();

        await screen.findByTestId('sidebar-env-env-home');
        await user.click(screen.getByLabelText('New session'));
        await user.click(await screen.findByText('Researcher'));
        await user.click(await screen.findByText('New sandbox'));
        fireEvent.submit((await screen.findByPlaceholderText('Researcher')).closest('form')!);

        await waitFor(() =>
          expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
            driveId: 'drive-1',
            envId: null,
            agentPageId: 'agent-1',
            name: '',
          }),
        );
      });

      test('given a plan that covers only Home, New sandbox is marked Pro and cannot be picked', async () => {
        mockUsePageAgents.mockImplementation((driveId, options) => {
          const base = defaultPageAgents(driveId, options);
          return { ...base, agentsByDrive: base.agentsByDrive.map((group) => ({ ...group, sandboxHomeOnly: true })) };
        });
        const user = userEvent.setup();
        respondWithSessions([], [{ id: 'env-home', name: 'Home', status: 'running', isHome: true }]);
        renderSidebar();

        await screen.findByTestId('sidebar-env-env-home');
        await user.click(screen.getByLabelText('New session'));
        await user.click(await screen.findByText('Researcher'));
        const option = (await screen.findByText('New sandbox')).closest('[role="option"]')!;
        expect(option.getAttribute('aria-disabled')).toBe('true');
        expect(option.textContent).toContain('Pro');
      });
    });

    test('WAITS for the environments listing rather than treating an in-flight fetch as "this drive has none"', async () => {
      const user = userEvent.setup();
      // The listing never settles while the user picks. `envs` is `[]`
      // throughout — indistinguishable from an environment-less drive to any
      // step machine that reads only `.length`, which is the bug: the palette
      // would jump to the name step and spawn `envId: null` into a drive that
      // HAS environments.
      let releaseEnvs: (() => void) | null = null;
      const envsLanded = new Promise<void>((resolve) => {
        releaseEnvs = resolve;
      });
      mockFetchWithAuth.mockImplementation(async (url: string) => {
        if (typeof url === 'string' && url.includes('/envs')) {
          await envsLanded;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              envs: [{ id: 'env-1', name: 'staging', status: 'running', driveId: 'drive-1', createdAt: '2026-08-01T00:00:00.000Z' }],
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ sessions: [] }) };
      });
      renderSidebar();

      await screen.findByPlaceholderText('Search sessions…');
      await user.click(screen.getByLabelText('New session'));
      await user.click(await screen.findByText('Researcher'));

      // Held, not advanced: no name form to type a name into and spawn from.
      expect(await screen.findByText(/Looking for environments/i)).toBeDefined();
      expect(screen.queryByPlaceholderText('Researcher')).toBeNull();

      await act(async () => {
        releaseEnvs!();
        await envsLanded;
      });

      // Once the answer arrives the real question is asked.
      expect(await screen.findByText('in staging')).toBeDefined();
      expect(mockPost).not.toHaveBeenCalled();
    });

    test('a failed environments listing says so and offers a way back, instead of passing the drive off as having none', async () => {
      const user = userEvent.setup();
      // ONLY the envs endpoint fails. The sessions listing is fine, which is
      // the case that matters: without a notice the drive is indistinguishable
      // from one that simply has no environments, and the env-bound session
      // below silently becomes an orphan for a reason nobody can see.
      let envsShouldFail = true;
      respondWithSessions(
        [envSession('ses-env', 'env-1', 'inside staging')],
        [{ id: 'env-1', name: 'staging', status: 'running' }],
        () => envsShouldFail,
      );
      renderSidebar();

      expect(await screen.findByText('Could not load environments')).toBeDefined();
      // The session is still shown — a drive's sessions do not depend on this
      // request — but under a group that admits it does not know the name.
      expect(screen.getByText('Unavailable environment')).toBeDefined();
      expect(screen.getByText('inside staging')).toBeDefined();

      envsShouldFail = false;
      await user.click(screen.getByLabelText('Try again loading environments'));

      expect(await screen.findByText('staging')).toBeDefined();
      expect(screen.queryByText('Could not load environments')).toBeNull();
      expect(screen.queryByText('Unavailable environment')).toBeNull();
    });

    test('an orphan group never prints the raw env id — an id is not a name a user could recognise', async () => {
      respondWithSessions([envSession('ses-env', 'env-missing-xyz', 'inside something')], []);
      renderSidebar();

      const envRow = await screen.findByTestId('sidebar-env-env-missing-xyz');
      expect(within(envRow).getByText('Unavailable environment')).toBeDefined();
      expect(screen.queryByText('env-missing-xyz')).toBeNull();
    });

    test('a FAILED env listing does not let the palette spawn ephemerally by default — it says so and offers a way out', async () => {
      const user = userEvent.setup();
      let envsShouldFail = true;
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'running' }], () => envsShouldFail);
      mockPost.mockResolvedValue({
        session: { workspaceId: 'ses-new', sessionId: 'ses-new' },
        conversationId: 'conv-new',
      });
      renderSidebar();

      await screen.findByPlaceholderText('Search sessions…');
      await user.click(screen.getByLabelText('New session'));
      await user.click(await screen.findByText('Researcher'));

      // A failed listing leaves `envs` at [] with loading finished — the exact
      // shape of "this drive has none". Sailing past it would spawn ephemeral
      // in a drive that HAS environments, silently.
      expect(await screen.findByText(/could not check which environments/i)).toBeDefined();
      expect(screen.queryByPlaceholderText('Researcher')).toBeNull();
      expect(mockPost).not.toHaveBeenCalled();

      envsShouldFail = false;
      await user.click(screen.getByRole('button', { name: 'Try again' }));

      // Recovered: the real question gets asked after all.
      expect(await screen.findByText('in staging')).toBeDefined();
    });

    test('the failed-listing escape hatch spawns ephemerally only as an explicit choice', async () => {
      const user = userEvent.setup();
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'running' }], () => true);
      mockPost.mockResolvedValue({
        session: { workspaceId: 'ses-new', sessionId: 'ses-new' },
        conversationId: 'conv-new',
      });
      renderSidebar();

      await screen.findByPlaceholderText('Search sessions…');
      await user.click(screen.getByLabelText('New session'));
      await user.click(await screen.findByText('Researcher'));
      await user.click(await screen.findByRole('button', { name: 'Use a new sandbox' }));

      const nameInput = await screen.findByPlaceholderText('Researcher');
      fireEvent.submit(nameInput.closest('form')!);

      await waitFor(() =>
        expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
          driveId: 'drive-1',
          envId: null,
          agentPageId: 'agent-1',
          name: '',
        }),
      );
    });

    test('an active search flattens the list — a matching env-bound session shows, its environment steps aside', async () => {
      const user = userEvent.setup();
      respondWithSessions(
        [envSession('ses-env', 'env-1', 'inside staging')],
        [{ id: 'env-1', name: 'staging', status: 'running' }],
      );
      renderSidebar();

      await screen.findByTestId('sidebar-env-env-1');
      await user.type(screen.getByPlaceholderText('Search sessions…'), 'inside');

      expect(screen.getByText('inside staging')).toBeDefined();
      expect(screen.queryByTestId('sidebar-env-env-1')).toBeNull();
    });
  });

  /**
   * LOCAL ENVIRONMENTS (Local Environments epic, [D-3]): a machine is a
   * SUBSTRATE of an environment, chosen in the ordinary create step — and that
   * step is the one place the one-time enrollment code is shown. Losing the
   * code is recoverable: an env whose machine has not enrolled offers "Show a
   * new code" from its row, backed by a server re-issue.
   */
  describe('local environments', () => {
    beforeEach(() => {
      useDriveStore.setState({ drives: [driveFixture('drive-1', 'Alpha')] });
    });
    const CODE = 'ABCDEFGHJKMNPQRSTVWX';
    const expiresAt = () => new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const localEnv = { id: 'env-mac', name: 'mac', driveId: 'drive-1', substrate: 'local' as const, status: 'disconnected' as const, label: 'jono-macstudio', enrolled: false, serverPolicy: { ops: ['fs_read', 'fs_write'], checkpoint: false }, ownerId: 'user-owner', capabilities: null, paused: false };
    const enableLocalEnvs = () =>
      mockUsePageAgents.mockImplementation((driveId?: string, options?: { enabled?: boolean }) => {
        const base = defaultPageAgents(driveId, options);
        return { ...base, localEnvsEnabled: true };
      });
    const openCreateStep = async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(await screen.findByLabelText('New session'));
      await user.click(await screen.findByText('New environment'));
      await screen.findByLabelText('Environment name');
    };

    test.each([true, false])('the owner opening a local row can only select Imago when opted in (%s)', async (visibleToGlobalAssistant) => {
      const user = userEvent.setup();
      mockUseAuth.mockReturnValue({ user: { id: 'user-owner', role: 'user' }, isLoading: false });
      mockUsePageAgents.mockImplementation((driveId?: string, options?: { enabled?: boolean }) => {
        const base = defaultPageAgents(driveId, options);
        return { ...base, agentsByDrive: base.agentsByDrive.map((group) => ({
          ...group, agents: [
            { id: 'agent-1', title: 'Researcher', driveId: group.driveId, sandboxEnabled: true },
            { id: 'ordinary-off', title: 'Notetaker', driveId: group.driveId, sandboxEnabled: false },
            { id: 'imago-page', title: 'Imago', driveId: group.driveId, sandboxEnabled: false },
          ],
        })) };
      });
      respondWithSessions([], [{
        ...localEnv, status: 'connected', enrolled: true, ownerId: 'user-owner', visibleToGlobalAssistant,
      }]);
      const listing = mockFetchWithAuth.getMockImplementation()!;
      mockFetchWithAuth.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (url === '/api/user/builtin-agents') {
          return Response.json({ agents: [{ key: 'imago', pageId: 'imago-page', title: 'Imago' }] });
        }
        return listing(url, init);
      });
      mockPost.mockResolvedValue({ session: { workspaceId: 'ses-new' }, conversationId: 'conv-new' });
      renderSidebar();
      const row = await screen.findByTestId('sidebar-env-env-mac');
      await user.click(within(row).getByLabelText('New session in mac'));
      expect(await screen.findByText('Researcher')).toBeDefined();
      expect(screen.queryByText('Notetaker')).toBeNull();
      if (visibleToGlobalAssistant) {
        await user.click(await screen.findByText('Imago', { exact: true }));
        const name = await screen.findByPlaceholderText('Imago');
        fireEvent.submit(name.closest('form')!);
        await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', {
          driveId: 'drive-1', envId: localEnv.id, agentPageId: 'imago-page', name: '',
        }));
      } else {
        expect(screen.queryByText('Imago', { exact: true })).toBeNull();
        expect(mockPost).not.toHaveBeenCalled();
      }
    });

    test('with the deployment flag off (the default), the create step offers no substrate choice at all — absent, not present-and-refusing', async () => {
      const user = userEvent.setup();
      respondWithSessions([], []);
      renderSidebar();
      await openCreateStep(user);
      expect(screen.queryByLabelText('This computer')).toBeNull();
      expect(screen.queryByLabelText('Cloud sandbox')).toBeNull();
      expect(screen.queryByLabelText('Machine label')).toBeNull();
    });

    test('given a cold agent directory, should reveal the session and environment actions together', async () => {
      const user = userEvent.setup();
      mockUsePageAgents.mockImplementation((driveId?: string, options?: { enabled?: boolean }) => ({
        ...defaultPageAgents(driveId, options),
        agentsByDrive: [],
        isLoading: true,
      }));
      respondWithSessions([], []);
      const { rerender } = renderSidebar();

      await user.click(await screen.findByLabelText('New session'));
      expect(await screen.findByRole('status', { name: 'Loading session options' })).toBeDefined();
      expect(screen.queryByText('Global Assistant')).toBeNull();
      expect(screen.queryByText('Shell', { exact: true })).toBeNull();
      expect(screen.queryByText('New environment')).toBeNull();

      enableLocalEnvs();
      rerender(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
          <AgentsSidebar />
        </SWRConfig>,
      );
      await screen.findByText('Researcher');
      expect(screen.getByText('Global Assistant')).toBeDefined();
      expect(screen.getByText('Shell', { exact: true })).toBeDefined();
      await user.click(screen.getByText('New environment'));
      expect(screen.getByLabelText('Environment name')).toBeDefined();
      expect((screen.getByLabelText('Cloud sandbox') as HTMLInputElement).checked).toBe(true);
      expect(screen.getByLabelText('This computer')).toBeDefined();
    });

    test('given an empty agent directory, should still offer both configured environment substrates', async () => {
      const user = userEvent.setup();
      mockUsePageAgents.mockImplementation((driveId?: string, options?: { enabled?: boolean }) => ({
        ...defaultPageAgents(driveId, options),
        agentsByDrive: [],
        localEnvsEnabled: true,
      }));
      respondWithSessions([], []);
      renderSidebar();
      await openCreateStep(user);
      expect(screen.getByLabelText('This computer')).toBeDefined();
    });

    test('with the flag on, leaving the default (cloud) selected posts the byte-identical body the cloud path always sent', async () => {
      const user = userEvent.setup();
      enableLocalEnvs();
      respondWithSessions([], []);
      mockPost.mockResolvedValue({ env: { id: 'env-new', name: 'dev', driveId: 'drive-1', substrate: 'sprite', status: 'none' } });
      renderSidebar();
      await openCreateStep(user);
      expect((screen.getByLabelText('Cloud sandbox') as HTMLInputElement).checked).toBe(true);
      expect(screen.queryByLabelText('Machine label')).toBeNull();
      await user.type(screen.getByLabelText('Environment name'), 'dev');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));
      await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/api/drives/drive-1/envs', { name: 'dev' }));
      // No code step for a cloud env: straight back to the target step.
      expect(await screen.findByText('Researcher')).toBeDefined();
      expect(screen.queryByText(/enrol/i)).toBeNull();
    });

    test('choosing "This computer" asks for ONE name and posts substrate local with that name as the machine label too, at Ask me', async () => {
      const user = userEvent.setup();
      enableLocalEnvs();
      respondWithSessions([], []);
      mockPost.mockResolvedValue({ env: localEnv, enrollment: { enrollmentId: 'enr_1', code: CODE, expiresAt: expiresAt() } });
      renderSidebar();
      await openCreateStep(user);
      await user.click(screen.getByText('Advanced setup'));
      await user.click(screen.getByLabelText('This computer'));
      // No second "what is it called" question: the name IS the machine's name.
      expect(screen.queryByLabelText('Machine label')).toBeNull();
      await user.type(screen.getByLabelText('Environment name'), 'mac');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));
      await waitFor(() =>
        expect(mockPost).toHaveBeenCalledWith('/api/drives/drive-1/envs', {
          name: 'mac',
          substrate: 'local',
          label: 'mac',
          // ONE access level, Ask me by default (LEN-7). The per-operation policy this form used to
          // send is refused by the server now, so this is also "the code step is reachable at all".
          accessLevel: 'ask_me',
        }),
      );
    });

    test('"This computer" offers ONE choice, the access level, with Ask me selected — no per-operation checkboxes — and keeps the boundary copy', async () => {
      const user = userEvent.setup();
      enableLocalEnvs();
      respondWithSessions([], []);
      renderSidebar();
      await openCreateStep(user);
      // Nothing level-shaped is on screen for a cloud sandbox.
      expect(screen.queryByLabelText('Access level')).toBeNull();
      await user.click(screen.getByText('Advanced setup'));
      await user.click(screen.getByLabelText('This computer'));
      const level = (await screen.findByLabelText('Access level')) as HTMLSelectElement;
      expect(level.value).toBe('ask_me');
      expect(within(level).getAllByRole('option').map((option) => option.textContent)).toEqual(['Files only', 'Ask me', 'Full access']);
      // The same words the Desktop dialog and the settings row show for the chosen level.
      expect(screen.getByText(/once you approve each new program/i)).toBeDefined();
      // The operation checkboxes this form used to turn into a server policy are gone.
      expect(screen.queryByLabelText('Run commands')).toBeNull();
      expect(screen.queryByLabelText('Read files')).toBeNull();
      expect(screen.queryByLabelText('Write files')).toBeNull();
      // Nothing is widened before it is confirmed: no Full access warning at Ask me.
      expect(screen.queryByTestId('new-env-access-level-warning')).toBeNull();
      // What runs does so as the person, with no sandbox around it.
      expect(screen.getByText(/no sandbox/i)).toBeDefined();
    });

    test('choosing Full access asks ONCE, with the warning every surface shows; Cancel leaves the computer at Ask me', async () => {
      const user = userEvent.setup();
      enableLocalEnvs();
      respondWithSessions([], []);
      renderSidebar();
      await openCreateStep(user);
      await user.click(screen.getByText('Advanced setup'));
      await user.click(screen.getByLabelText('This computer'));
      await user.selectOptions(screen.getByLabelText('Access level'), 'full_access');
      const confirm = await screen.findByRole('alertdialog');
      expect(confirm.textContent).toContain('Give this computer Full access?');
      expect(confirm.textContent).toContain('seatbelt for common accidents and not a boundary');
      await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect((screen.getByLabelText('Access level') as HTMLSelectElement).value).toBe('ask_me');
      expect(screen.queryByTestId('new-env-access-level-warning')).toBeNull();
    });

    test('confirming Full access posts the computer at Full access', async () => {
      const user = userEvent.setup();
      enableLocalEnvs();
      respondWithSessions([], []);
      mockPost.mockResolvedValue({ env: localEnv, enrollment: { enrollmentId: 'enr_1', code: CODE, expiresAt: expiresAt() } });
      renderSidebar();
      await openCreateStep(user);
      await user.click(screen.getByText('Advanced setup'));
      await user.click(screen.getByLabelText('This computer'));
      await user.type(screen.getByLabelText('Environment name'), 'mac');
      await user.selectOptions(screen.getByLabelText('Access level'), 'full_access');
      await user.click(await screen.findByTestId('new-env-access-level-confirm-button'));
      // Chosen and confirmed: the warning stays beside the choice.
      expect(screen.getByTestId('new-env-access-level-warning')).toBeDefined();
      await user.click(screen.getByRole('button', { name: 'Create environment' }));
      await waitFor(() =>
        expect(mockPost).toHaveBeenCalledWith('/api/drives/drive-1/envs', { name: 'mac', substrate: 'local', label: 'mac', accessLevel: 'full_access' }),
      );
    });

    test('the level resets to Ask me when a create step OPENS: choose Files only, cancel, reopen ⇒ Ask me (Codex P1)', async () => {
      const user = userEvent.setup();
      enableLocalEnvs();
      respondWithSessions([], []);
      renderSidebar();
      await openCreateStep(user);
      await user.click(screen.getByText('Advanced setup'));
      await user.click(screen.getByLabelText('This computer'));
      await user.selectOptions(await screen.findByLabelText('Access level'), 'files_only');
      expect((screen.getByLabelText('Access level') as HTMLSelectElement).value).toBe('files_only');
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      await user.click(await screen.findByText('New environment'));
      await user.click(screen.getByText('Advanced setup'));
      await user.click(await screen.findByLabelText('This computer'));
      expect((await screen.findByLabelText('Access level') as HTMLSelectElement).value).toBe('ask_me');
    });

    test('create at Files only, then open another create step ⇒ Ask me again', async () => {
      const user = userEvent.setup();
      enableLocalEnvs();
      respondWithSessions([], []);
      mockPost.mockResolvedValue({ env: localEnv, enrollment: { enrollmentId: 'enr_1', code: CODE, expiresAt: expiresAt() } });
      renderSidebar();
      await openCreateStep(user);
      await user.click(screen.getByText('Advanced setup'));
      await user.click(screen.getByLabelText('This computer'));
      await user.type(screen.getByLabelText('Environment name'), 'mac');
      await user.selectOptions(screen.getByLabelText('Access level'), 'files_only');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));
      await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/api/drives/drive-1/envs', expect.objectContaining({ accessLevel: 'files_only' })));
      await user.click(await screen.findByRole('button', { name: 'Done' }));
      await user.click(await screen.findByText('New environment'));
      await user.click(screen.getByText('Advanced setup'));
      await user.click(await screen.findByLabelText('This computer'));
      expect((await screen.findByLabelText('Access level') as HTMLSelectElement).value).toBe('ask_me');
    });

    test('a local create shows the code ONCE with the exact commands for this origin, its expiry, and the boundary statement; Done returns to the flow and the code is gone', async () => {
      const user = userEvent.setup();
      enableLocalEnvs();
      respondWithSessions([], []);
      mockPost.mockResolvedValue({ env: localEnv, enrollment: { enrollmentId: 'enr_1', code: CODE, expiresAt: expiresAt() } });
      renderSidebar();
      await openCreateStep(user);
      await user.click(screen.getByText('Advanced setup'));
      await user.click(screen.getByLabelText('This computer'));
      await user.type(screen.getByLabelText('Environment name'), 'mac');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));

      // The code, exactly once on screen, in its own element.
      const code = await screen.findByTestId('enrollment-code');
      expect(code.textContent).toBe(CODE);
      // The commands, with the real values and the origin the app is served from.
      const commands = screen.getByTestId('enrollment-commands').textContent ?? '';
      expect(commands).toContain(`pagespace env enroll enr_1 ${CODE} --host ${window.location.origin}`);
      expect(commands).toContain(`pagespace env connect enr_1 --host ${window.location.origin}`);
      expect(commands.indexOf('env enroll')).toBeLessThan(commands.indexOf('env connect'));
      // The expiry, and what the person is agreeing to (the README's words, not softer ones).
      expect(screen.getByText(/expires/i)).toBeDefined();
      expect(screen.getByText(/runs as you/i)).toBeDefined();
      expect(screen.getByText(/every later command of that kind/i)).toBeDefined();
      // Never refetched: the only request that ever carried the code is the create.
      expect(mockPost).toHaveBeenCalledTimes(1);

      await user.click(screen.getByRole('button', { name: 'Done' }));
      // Back on the target step (where the create was asked from), and the code is gone.
      expect(await screen.findByText('Researcher')).toBeDefined();
      expect(screen.queryByTestId('enrollment-code')).toBeNull();
      expect(screen.queryByText(CODE)).toBeNull();
    });

    test('copying puts the code on the clipboard', async () => {
      const user = userEvent.setup();
      enableLocalEnvs();
      respondWithSessions([], []);
      mockPost.mockResolvedValue({ env: localEnv, enrollment: { enrollmentId: 'enr_1', code: CODE, expiresAt: expiresAt() } });
      renderSidebar();
      await openCreateStep(user);
      await user.click(screen.getByText('Advanced setup'));
      await user.click(screen.getByLabelText('This computer'));
      await user.type(screen.getByLabelText('Environment name'), 'mac');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));
      await user.click(await screen.findByRole('button', { name: 'Copy code' }));
      expect(await navigator.clipboard.readText()).toBe(CODE);
      await user.click(screen.getByRole('button', { name: 'Copy commands' }));
      expect(await navigator.clipboard.readText()).toContain(`pagespace env enroll enr_1 ${CODE}`);
    });

    test('a local env created from the ENV step is not auto-selected (its machine has not enrolled): the env step re-asks, now listing it as a local machine', async () => {
      const user = userEvent.setup();
      enableLocalEnvs();
      // The listing the server would return AFTER the create: the palette
      // revalidates behind its optimistic write, so the mock must answer with
      // the new env or the revalidation would (in the test only) erase it.
      const listed: EnvFixture[] = [{ id: 'env-1', name: 'staging', status: 'running' }];
      respondWithSessions([], listed);
      mockPost.mockImplementationOnce(async () => {
        listed.push({ id: 'env-mac', name: 'mac', status: 'disconnected', substrate: 'local', label: 'jono-macstudio', enrolled: false });
        return { env: localEnv, enrollment: { enrollmentId: 'enr_1', code: CODE, expiresAt: expiresAt() } };
      });
      renderSidebar();
      await screen.findByTestId('sidebar-env-env-1');
      await user.click(screen.getByLabelText('New session'));
      await user.click(await screen.findByText('Researcher'));
      await user.click(await screen.findByText('New environment…'));
      await user.click(screen.getByText('Advanced setup'));
      await user.click(await screen.findByLabelText('This computer'));
      await user.type(screen.getByLabelText('Environment name'), 'mac');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));
      await user.click(await screen.findByRole('button', { name: 'Done' }));
      // The env step again — NOT the name step with the new env preselected.
      expect(await screen.findByText('New sandbox')).toBeDefined();
      expect(screen.queryByPlaceholderText('Researcher')).toBeNull();
      expect(screen.getByText('in mac')).toBeDefined();
      expect(screen.getByText('on jono-macstudio')).toBeDefined();
    });

    test('an agent with its sandbox off is never offered a local machine — cloud environments stay', async () => {
      const user = userEvent.setup();
      enableLocalEnvs();
      respondWithSessions([], [
        { id: 'env-1', name: 'staging', status: 'running' },
        { id: 'env-mac', name: 'mac', status: 'connected', substrate: 'local', label: 'jono-macstudio', enrolled: true },
      ]);
      renderSidebar();
      await screen.findByTestId('sidebar-env-env-1');
      await user.click(screen.getByLabelText('New session'));
      await user.click(await screen.findByText('Notetaker'));
      expect(await screen.findByText('in staging')).toBeDefined();
      expect(screen.queryByText('in mac')).toBeNull();
    });

    test("an environment row's \"+\" offers only agents that can run there", async () => {
      const user = userEvent.setup();
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'running' }]);
      renderSidebar();
      const envRow = await screen.findByTestId('sidebar-env-env-1');
      await user.click(within(envRow).getByLabelText('New session in staging'));
      expect(await screen.findByText('Researcher')).toBeDefined();
      expect(screen.getByText('Global Assistant')).toBeDefined();
      expect(screen.queryByText('Notetaker')).toBeNull();
    });

    test('a local create that lands after the palette was closed still shows the code — the credential is never silently dropped', async () => {
      const user = userEvent.setup();
      enableLocalEnvs();
      respondWithSessions([], []);
      let resolveCreate: ((value: unknown) => void) | undefined;
      mockPost.mockImplementationOnce(() => new Promise((resolve) => { resolveCreate = resolve; }));
      renderSidebar();
      await openCreateStep(user);
      await user.click(screen.getByText('Advanced setup'));
      await user.click(screen.getByLabelText('This computer'));
      await user.type(screen.getByLabelText('Environment name'), 'mac');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));
      await user.keyboard('{Escape}');
      expect(screen.queryByLabelText('Environment name')).toBeNull();

      await act(async () => {
        resolveCreate?.({ env: localEnv, enrollment: { enrollmentId: 'enr_1', code: CODE, expiresAt: expiresAt() } });
      });
      expect((await screen.findByTestId('enrollment-code')).textContent).toBe(CODE);
      await user.click(screen.getByRole('button', { name: 'Done' }));
      expect(screen.queryByTestId('enrollment-code')).toBeNull();
    });

    test('a late code shown over a NEWER create form hands that form back exactly as it was when dismissed (Codex on #3058)', async () => {
      const user = userEvent.setup();
      enableLocalEnvs();
      respondWithSessions([], []);
      let resolveFirst: ((value: unknown) => void) | undefined;
      mockPost
        .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
        // The newer form's own create: still in flight when the old code lands.
        .mockImplementationOnce(() => new Promise(() => {}));
      renderSidebar();

      // First create: submitted, then abandoned.
      await openCreateStep(user);
      await user.click(screen.getByText('Advanced setup'));
      await user.click(screen.getByLabelText('This computer'));
      await user.type(screen.getByLabelText('Environment name'), 'mac');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));
      await user.keyboard('{Escape}');

      // A newer create, half-filled and submitted.
      await openCreateStep(user);
      await user.click(screen.getByText('Advanced setup'));
      await user.click(screen.getByLabelText('This computer'));
      await user.selectOptions(screen.getByLabelText('Access level'), 'files_only');
      await user.type(screen.getByLabelText('Environment name'), 'studio');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));
      expect(screen.getByRole('button', { name: 'Creating…' })).toBeDisabled();

      // The FIRST create lands now: its code pre-empts the newer form.
      await act(async () => {
        resolveFirst?.({ env: localEnv, enrollment: { enrollmentId: 'enr_1', code: CODE, expiresAt: expiresAt() } });
      });
      expect((await screen.findByTestId('enrollment-code')).textContent).toBe(CODE);
      await user.click(screen.getByRole('button', { name: 'Done' }));

      // The newer form is back as it was: its text, its choices, and its
      // request still in flight — not a blank form with Create re-enabled.
      expect((screen.getByLabelText('Environment name') as HTMLInputElement).value).toBe('studio');
      expect((screen.getByLabelText('This computer') as HTMLInputElement).checked).toBe(true);
      expect((screen.getByLabelText('Access level') as HTMLSelectElement).value).toBe('files_only');
      expect(screen.getByRole('button', { name: 'Creating…' })).toBeDisabled();
      expect(mockPost).toHaveBeenCalledTimes(2);
    });

    test('a late code shown over the session-name step hands back the name being typed when dismissed (Codex on #3058)', async () => {
      const user = userEvent.setup();
      enableLocalEnvs();
      respondWithSessions([], [{ id: 'env-1', name: 'staging', status: 'running' }]);
      let resolveCreate: ((value: unknown) => void) | undefined;
      mockPost.mockImplementationOnce(() => new Promise((resolve) => { resolveCreate = resolve; }));
      renderSidebar();
      await screen.findByTestId('sidebar-env-env-1');

      // A local create, submitted and then abandoned.
      await openCreateStep(user);
      await user.click(screen.getByText('Advanced setup'));
      await user.click(screen.getByLabelText('This computer'));
      await user.type(screen.getByLabelText('Environment name'), 'mac');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));
      await user.keyboard('{Escape}');

      // A new session flow, part-way through naming.
      await user.click(screen.getByLabelText('New session'));
      await user.click(await screen.findByText('Researcher'));
      await user.click(await screen.findByText('New sandbox'));
      await user.type(await screen.findByLabelText('Session name'), 'api refactor');

      // The abandoned create lands: its code covers the naming step.
      await act(async () => {
        resolveCreate?.({ env: localEnv, enrollment: { enrollmentId: 'enr_1', code: CODE, expiresAt: expiresAt() } });
      });
      expect((await screen.findByTestId('enrollment-code')).textContent).toBe(CODE);
      await user.click(screen.getByRole('button', { name: 'Done' }));

      // Back on the naming step with what was typed, not a blank field.
      expect((screen.getByLabelText('Session name') as HTMLInputElement).value).toBe('api refactor');
    });

    test('a local env row says it is a computer, names the machine, and reads as awaiting enrollment until a machine enrols', async () => {
      respondWithSessions([], [{ id: 'env-mac', name: 'mac', status: 'disconnected', substrate: 'local', label: 'jono-macstudio', enrolled: false }]);
      renderSidebar();
      const row = await screen.findByTestId('sidebar-env-env-mac');
      expect(within(row).getByText('mac')).toBeDefined();
      expect(within(row).getByText('jono-macstudio')).toBeDefined();
      expect(within(row).getByLabelText('Local environment')).toBeDefined();
      expect(within(row).getByLabelText('Awaiting enrollment')).toBeDefined();
    });

    test('an enrolled local env whose machine is away reads as not connected — never as awaiting enrollment', async () => {
      respondWithSessions([], [{ id: 'env-mac', name: 'mac', status: 'disconnected', substrate: 'local', label: 'jono-macstudio', enrolled: true }]);
      renderSidebar();
      const row = await screen.findByTestId('sidebar-env-env-mac');
      expect(within(row).getByLabelText('Machine not connected')).toBeDefined();
      expect(within(row).queryByLabelText('Awaiting enrollment')).toBeNull();
    });

    test('an admin gets "Show a new code" on an awaiting-enrollment row, which re-issues on the server and shows the fresh code once', async () => {
      const user = userEvent.setup();
      respondWithSessions([], [{ id: 'env-mac', name: 'mac', status: 'disconnected', substrate: 'local', label: 'jono-macstudio', enrolled: false }]);
      mockPost.mockResolvedValue({ enrollment: { enrollmentId: 'enr_1', code: CODE, expiresAt: expiresAt() } });
      renderSidebar();
      const row = await screen.findByTestId('sidebar-env-env-mac');
      await user.click(within(row).getByLabelText('Environment actions'));
      await user.click(await screen.findByText('Show a new code'));
      await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/api/drives/drive-1/envs/env-mac/enrollment-code'));
      expect((await screen.findByTestId('enrollment-code')).textContent).toBe(CODE);
      expect(screen.getByTestId('enrollment-commands').textContent).toContain(`pagespace env enroll enr_1 ${CODE}`);
      await user.click(screen.getByRole('button', { name: 'Done' }));
      await waitFor(() => expect(screen.queryByTestId('enrollment-code')).toBeNull());
    });

    /**
     * A LOCAL ROW IS A ROW, LIKE A CLOUD ONE. The machine's activity (Running
     * now / Recent) lives on the environment's settings page, not under its
     * sidebar row: there it read "nothing running" beside a live session and
     * pushed the agent list down. The sidebar never even asks the activity
     * route. Starting a session on the machine is still its owner's alone ([D-6]).
     */
    describe('a local env row', () => {
      const enrolledMac = (ownerId: string) => ({ id: 'env-mac', name: 'mac', status: 'connected' as const, substrate: 'local' as const, label: 'jono-macstudio', enrolled: true, ownerId, capabilities: null, paused: false, serverPolicy: { ops: ['exec'], checkpoint: false } });
      const running = { id: 'row-1', envId: 'env-mac', grantId: 'g-1', userId: 'user-owner', sessionId: 's', conversationId: 'c', op: 'exec', summary: "exec: sh -c 'bun test'", verdict: 'signed', exitCode: null, challengeId: null, approvalScope: null, ts: '2026-09-09T12:00:00.000Z', resultAt: null };

      test('even the machine OWNER\'s enrolled row renders no activity panel, and the activity route is never asked', async () => {
        mockUseAuth.mockReturnValue({ user: { id: 'user-owner', role: 'user' }, isLoading: false });
        activityRows = [running];
        respondWithSessions([], [enrolledMac('user-owner') as unknown as EnvFixture]);
        renderSidebar();
        const row = await screen.findByTestId('sidebar-env-env-mac');
        // The row is fully rendered (the owner's "+" is there) before we assert the absence.
        expect(within(row).getByLabelText('New session in mac')).toBeDefined();
        expect(screen.queryByTestId('env-activity-panel-env-mac')).toBeNull();
        expect(screen.queryByText(/Running now/)).toBeNull();
        expect(screen.queryByText("exec: sh -c 'bun test'")).toBeNull();
        expect(mockFetchWithAuth.mock.calls.some(([url]) => typeof url === 'string' && url.endsWith('/activity'))).toBe(false);
      });

      test('the machine OWNER gets a "+" to start a session on it, once it has enrolled', async () => {
        mockUseAuth.mockReturnValue({ user: { id: 'user-owner', role: 'user' }, isLoading: false });
        respondWithSessions([], [enrolledMac('user-owner') as unknown as EnvFixture]);
        renderSidebar();
        const row = await screen.findByTestId('sidebar-env-env-mac');
        expect(within(row).getByLabelText('New session in mac')).toBeDefined();
      });

      test('nobody else gets the "+": the server binds a computer for its owner alone', async () => {
        mockUseAuth.mockReturnValue({ user: { id: 'user-admin', role: 'user' }, isLoading: false });
        respondWithSessions([], [enrolledMac('user-owner') as unknown as EnvFixture]);
        renderSidebar();
        const row = await screen.findByTestId('sidebar-env-env-mac');
        expect(within(row).queryByLabelText('New session in mac')).toBeNull();
      });

      test('no "+" while the machine is still awaiting enrollment, even for the owner', async () => {
        mockUseAuth.mockReturnValue({ user: { id: 'user-owner', role: 'user' }, isLoading: false });
        respondWithSessions([], [{ ...enrolledMac('user-owner'), enrolled: false, status: 'disconnected' } as unknown as EnvFixture]);
        renderSidebar();
        const row = await screen.findByTestId('sidebar-env-env-mac');
        expect(within(row).queryByLabelText('New session in mac')).toBeNull();
      });

      test('a machine named the same as its environment shows the name once', async () => {
        respondWithSessions([], [{ ...enrolledMac('user-owner'), label: 'mac' } as unknown as EnvFixture]);
        renderSidebar();
        const row = await screen.findByTestId('sidebar-env-env-mac');
        expect(within(row).getAllByText('mac')).toHaveLength(1);
      });
    });

    test('"Show a new code" is withheld once a machine has enrolled, and from a member', async () => {
      const user = userEvent.setup();
      respondWithSessions([], [{ id: 'env-mac', name: 'mac', status: 'connected', substrate: 'local', label: 'jono-macstudio', enrolled: true }]);
      renderSidebar();
      const row = await screen.findByTestId('sidebar-env-env-mac');
      await user.click(within(row).getByLabelText('Environment actions'));
      expect(await screen.findByText('Rename')).toBeDefined();
      expect(screen.queryByText('Show a new code')).toBeNull();
    });

    /**
     * THE ROW MUST MOVE ON ITS OWN. `enrolledAt` changes from the CLI, outside
     * every write path this app has, and the env listing neither polls nor
     * revalidates on focus. Without this a person follows the dialog's two
     * commands and watches a row that never stops saying "Awaiting
     * enrollment" (Codex P1 on #2564).
     */
    test('a row awaiting enrollment picks up enrolled + connected without a reload — the listing polls while any local env awaits, and stops once none does', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const listed: EnvFixture[] = [{ id: 'env-mac', name: 'mac', status: 'disconnected', substrate: 'local', label: 'jono-macstudio', enrolled: false }];
        respondWithSessions([], listed);
        renderSidebar();
        const row = await screen.findByTestId('sidebar-env-env-mac');
        expect(within(row).getByLabelText('Awaiting enrollment')).toBeDefined();
        const envCallsBefore = mockFetchWithAuth.mock.calls.filter(([url]) => String(url).includes('/envs')).length;

        // The machine enrols and connects, on the CLI.
        listed[0] = { ...listed[0]!, status: 'connected', enrolled: true };
        await act(async () => { await vi.advanceTimersByTimeAsync(LOCAL_ENV_ENROLLMENT_POLL_MS + 50); });
        await waitFor(() => expect(within(screen.getByTestId('sidebar-env-env-mac')).getByLabelText('Machine connected')).toBeDefined());
        expect(mockFetchWithAuth.mock.calls.filter(([url]) => String(url).includes('/envs')).length).toBeGreaterThan(envCallsBefore);

        // Nothing awaits any more: the poll stops.
        const settled = mockFetchWithAuth.mock.calls.filter(([url]) => String(url).includes('/envs')).length;
        await act(async () => { await vi.advanceTimersByTimeAsync(LOCAL_ENV_ENROLLMENT_POLL_MS * 3); });
        expect(mockFetchWithAuth.mock.calls.filter(([url]) => String(url).includes('/envs')).length).toBe(settled);
      } finally {
        vi.useRealTimers();
      }
    });

    test('an already_enrolled refusal refreshes the listing so the row self-heals', async () => {
      const user = userEvent.setup();
      const listed: EnvFixture[] = [{ id: 'env-mac', name: 'mac', status: 'disconnected', substrate: 'local', label: 'jono-macstudio', enrolled: false }];
      respondWithSessions([], listed);
      mockPost.mockImplementation(async () => {
        listed[0] = { ...listed[0]!, status: 'connected', enrolled: true };
        throw new ApiRequestError('A machine has already enrolled in this environment', 409, { reason: 'already_enrolled' });
      });
      renderSidebar();
      const row = await screen.findByTestId('sidebar-env-env-mac');
      await user.click(within(row).getByLabelText('Environment actions'));
      await user.click(await screen.findByText('Show a new code'));
      await waitFor(() => expect(within(screen.getByTestId('sidebar-env-env-mac')).getByLabelText('Machine connected')).toBeDefined());
      expect(within(screen.getByTestId('sidebar-env-env-mac')).queryByLabelText('Awaiting enrollment')).toBeNull();
    });

    test('the code step says, BEFORE the commands, which platforms run them (Windows included) and that the folder becomes the root', async () => {
      const user = userEvent.setup();
      enableLocalEnvs();
      respondWithSessions([], []);
      mockPost.mockResolvedValue({ env: localEnv, enrollment: { enrollmentId: 'enr_1', code: CODE, expiresAt: expiresAt() } });
      renderSidebar();
      await openCreateStep(user);
      await user.click(screen.getByText('Advanced setup'));
      await user.click(screen.getByLabelText('This computer'));
      await user.type(screen.getByLabelText('Environment name'), 'mac');
      await user.click(screen.getByRole('button', { name: 'Create environment' }));
      const panel = (await screen.findByTestId('enrollment-commands')).closest('[data-testid="enrollment-panel"]') as HTMLElement;
      const text = panel.textContent ?? '';
      expect(text).toMatch(/macOS, Linux and Windows/);
      expect(text).toMatch(/PowerShell/);
      expect(text).toMatch(/install Git for Windows first/);
      expect(text).not.toMatch(/Do not enrol from a Windows machine/);
      expect(text.indexOf('macOS, Linux and Windows')).toBeLessThan(text.indexOf('pagespace env enroll'));
    });

    test('a refused re-issue (the machine enrolled meanwhile) is reported, not shown as a code', async () => {
      const user = userEvent.setup();
      respondWithSessions([], [{ id: 'env-mac', name: 'mac', status: 'disconnected', substrate: 'local', label: 'jono-macstudio', enrolled: false }]);
      mockPost.mockRejectedValue(new ApiRequestError('A machine has already enrolled in this environment', 409, { reason: 'already_enrolled' }));
      renderSidebar();
      const row = await screen.findByTestId('sidebar-env-env-mac');
      await user.click(within(row).getByLabelText('Environment actions'));
      await user.click(await screen.findByText('Show a new code'));
      await waitFor(() => expect(mockToastError).toHaveBeenCalled());
      expect(screen.queryByTestId('enrollment-code')).toBeNull();
    });
  });
});
