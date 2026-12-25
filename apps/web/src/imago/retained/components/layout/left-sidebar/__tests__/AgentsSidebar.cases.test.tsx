// @vitest-environment jsdom
import '@/imago/retained/test/setup';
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
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SWRConfig } from 'swr';

const mockPush = vi.fn();
const mockUseAuth = vi.fn();
const mockUseParams = vi.fn<() => { driveId?: string }>(() => ({ driveId: 'drive-1' }));
const mockUsePathname = vi.fn(() => '/dashboard/drive-1/agents');
const mockUseBreakpoint = vi.fn(() => false);

vi.mock('@/imago/retained-adapters/navigation', async (original) => ({
  ...(await original<object>()),
  useParams: () => mockUseParams(),
  usePathname: () => mockUsePathname(),
  useRouter: () => ({ push: mockPush }),
}));

vi.mock('@/imago/retained/hooks/useAuth', () => ({ useAuth: () => mockUseAuth() }));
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
vi.mock('@/imago/retained/hooks/page-agents/usePageAgents', () => ({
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

const mockToastError = vi.hoisted(() => vi.fn());
const mockToastSuccess = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: (...args: unknown[]) => mockToastSuccess(...args),
  },
}));

import { within } from '@testing-library/react';
import AgentsSidebar, {  } from '@/imago/retained/components/layout/left-sidebar/AgentsSidebar';
import { useAgentSurfaceStore } from '@/imago/retained/stores/agents/useAgentSurfaceStore';
import {
    __resetWorkspaceQueuesForTests,
} from '@/imago/retained/stores/agent-workspace/useAgentWorkspaceStore';
import type { WorkspaceNode } from '@pagespace/lib/agent-workspaces/workspace-node';
import type { WorkspaceNodeTarget } from '@pagespace/lib/agent-workspaces/workspace-node-wire';
import { useLayoutStore } from '@/imago/retained/stores/useLayoutStore';
import { useDriveStore, type Drive } from '@/hooks/useDrive';
import { useEditingStore } from '@/stores/useEditingStore';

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

        await screen.findByText('Imago');
        await user.click(within(groupContainer('Imago')).getByRole('button', { name: /^New session/i }));

        await screen.findByText('in Home');
        expect(mockFetchWithAuth).toHaveBeenCalledWith('/api/drives/drive-1/envs');
        const options = screen.getAllByRole('option').map((el) => el.textContent ?? '');
        expect(options.slice(0, 2)).toEqual(['Use assistant default', 'in Home']);

        await user.click(screen.getByText(choice));
        fireEvent.submit((await screen.findByPlaceholderText('Imago')).closest('form')!);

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

        await screen.findByText('Imago');
        await user.click(within(groupContainer('Imago')).getByRole('button', { name: /^New session/i }));
        await user.click(await screen.findByText('New sandbox'));
        fireEvent.submit((await screen.findByPlaceholderText('Imago')).closest('form')!);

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

        await screen.findByText('Imago');
        await user.click(within(groupContainer('Imago')).getByRole('button', { name: /^New session/i }));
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

        await screen.findByText('Imago');
        await user.click(within(groupContainer('Imago')).getByRole('button', { name: /^New session/i }));
        fireEvent.submit((await screen.findByPlaceholderText('Imago')).closest('form')!);

        await waitFor(() =>
          expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', { driveId: null, agentPageId: null, name: '' }),
        );
      });

      test("a failed Home env listing does not strand the spawn: it goes on to naming and OMITS envId for the server's Home default", async () => {
        mockPost.mockResolvedValue(spawned);
        respondWithSessions([], [HOME_ENV], () => true);
        const user = userEvent.setup();
        renderSidebar();

        await screen.findByText('Imago');
        await user.click(within(groupContainer('Imago')).getByRole('button', { name: /^New session/i }));
        fireEvent.submit((await screen.findByPlaceholderText('Imago')).closest('form')!);

        await waitFor(() =>
          expect(mockPost).toHaveBeenCalledWith('/api/agent-workspaces', { driveId: null, agentPageId: null, name: '' }),
        );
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

    beforeEach(() => {
      useDriveStore.setState({ drives: [driveFixture('drive-1', 'Alpha')] });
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
    const enableLocalEnvs = () =>
      mockUsePageAgents.mockImplementation((driveId?: string, options?: { enabled?: boolean }) => {
        const base = defaultPageAgents(driveId, options);
        return { ...base, localEnvsEnabled: true };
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
      expect(screen.getByText('Imago')).toBeDefined();
      expect(screen.queryByText('Notetaker')).toBeNull();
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
    });
  });
});
