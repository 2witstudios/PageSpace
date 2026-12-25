import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeAll, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import type { KnownAgentsProps } from '@/imago/ui/chat/use-chat-data/known-agents';
import type { Shell as ShellComponent } from '@/imago/ui/frame/shell/shell';
import type { FirstPaintProps } from '@/imago/ui/frame/viewport/first-paint';
import { FileObject } from '@/imago/ui/files/file-object/file-object';
import { PageObject } from '@/imago/ui/files/page-object/page-object';

// getViewer() itself is proven against Postgres in
// lib/auth/get-viewer.integration.test.ts; here it is every route's seam.
const getViewer = vi.hoisted(() => vi.fn());
vi.mock('@/imago/lib/auth/get-viewer', () => ({ getViewer }));
// getHomeDrive() is proven against Postgres with the root page
// (app/page.integration.test.ts); here the layout only passes its id on.
const getHomeDrive = vi.hoisted(() => vi.fn());
// listAccessibleDrives() is the same service apps/web's GET /api/drives
// answers with; here the layout only hands its rows to the shell.
const listAccessibleDrives = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/lib/services/drive-service', () => ({ getHomeDrive, listAccessibleDrives }));
// getUserDriveAccess() is the centralized drive access check
// (packages/lib/src/permissions); here it is the drive gate's seam.
const getUserDriveAccess = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/lib/permissions/permissions', () => ({ getUserDriveAccess }));
const readBuiltinAgents = vi.hoisted(() => vi.fn());
vi.mock('@/lib/agents/builtin-agent-pointers', () => ({ readBuiltinAgents }));

// What the first paint is drawn from: the remembered frame and the user agent.
const request = vi.hoisted(() => ({ tier: undefined as string | undefined, userAgent: null as string | null }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (name === 'imago-tier' && request.tier !== undefined ? { name, value: request.tier } : undefined) }),
  headers: async () => new Headers(request.userAgent === null ? {} : { 'user-agent': request.userAgent }),
}));

const appDir = join(__dirname, '..');
const shellDir = __dirname;

const viewer = { userId: 'user-1', role: 'user', sessionId: 'session-1', actor: { kind: 'user' as const, userId: 'user-1' } };

const redirect = Object.assign(new Error('NEXT_REDIRECT'), {
  digest: 'NEXT_REDIRECT;replace;https://pagespace.ai/auth/signin?next=%2Fd;307;',
});

type Params = Promise<{ readonly driveId: string; readonly pageId: string; readonly conversationId: string }>;

type Page = (props: { readonly params: Params }) => Promise<ReactNode>;

/** What Next hands a dynamic route: its segments, as a Promise (Next 15). */
const props = () => ({ params: Promise.resolve({ driveId: 'drive-1', pageId: 'page-1', conversationId: 'c-1' }) });

/** Every stage route below the shell, and what it renders into the object slot. */
const routes: readonly { readonly path: string; readonly load: () => Promise<{ default: Page }>; readonly object: string | null }[] = [
  { path: 'd/[driveId]', load: () => import('./d/[driveId]/page'), object: null },
  { path: 'd/[driveId]/files', load: () => import('./d/[driveId]/files/page'), object: null },
  { path: 'd/[driveId]/files/[pageId]', load: () => import('./d/[driveId]/files/[pageId]/page'), object: 'page-object' },
  { path: 'd/[driveId]/messages', load: () => import('./d/[driveId]/messages/page'), object: null },
  { path: 'd/[driveId]/messages/[pageId]', load: () => import('./d/[driveId]/messages/[pageId]/page'), object: 'channel-thread' },
  { path: 'd/[driveId]/tasks', load: () => import('./d/[driveId]/tasks/page'), object: null },
  { path: 'd/[driveId]/settings', load: () => import('./d/[driveId]/settings/page'), object: 'drive-settings' },
  { path: 'dm', load: () => import('./dm/page'), object: null },
  { path: 'dm/[conversationId]', load: () => import('./dm/[conversationId]/page'), object: 'conversation-object' },
  { path: 'account', load: () => import('./account/page'), object: 'account' },
];


const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });

/** Rows as listAccessibleDrives returns them (DriveWithAccess). */
const driveRow = (id: string, name: string, kind: 'HOME' | 'STANDARD') => ({
  id,
  name,
  slug: name.toLowerCase(),
  ownerId: 'user-1',
  kind,
  isTrashed: false,
  trashedAt: null,
  drivePrompt: 'secret prompt',
  createdAt: new Date(0),
  updatedAt: new Date(0),
  isOwned: true,
  role: 'OWNER',
  canCreatePages: true,
  lastAccessedAt: null,
  homePageId: null,
  orgId: null,
  orgVisibility: 'OPEN',
  avatarUrl: null,
  color: null,
});

const loadTaskPage = () => import('./d/[driveId]/tasks/[pageId]/page');

// The first import of the layout pulls in the whole Shell tree (and each
// route its own): ~0.5s locally, past vitest's 5s test timeout on a loaded
// CI runner. Pay that once here so each test times only its own render.
const WARM_UP_TIMEOUT_MS = 60_000;

beforeAll(async () => {
  await Promise.all([
    import('./layout'),
    import('./d/[driveId]/layout'),
    import('@/imago/ui/frame/shell/shell'),
    import('@/imago/ui/tasks/task-object/task-object'),
    loadTaskPage(),
    ...routes.map((route) => route.load()),
  ]);
}, WARM_UP_TIMEOUT_MS);

beforeEach(() => {
  getViewer.mockReset();
  getHomeDrive.mockReset();
  getHomeDrive.mockResolvedValue({ id: 'home-1', kind: 'HOME', ownerId: 'user-1' });
  listAccessibleDrives.mockReset();
  listAccessibleDrives.mockResolvedValue([driveRow('d-alpha', 'Alpha', 'STANDARD'), driveRow('home-1', 'Home', 'HOME')]);
  getUserDriveAccess.mockReset();
  readBuiltinAgents.mockReset();
  readBuiltinAgents.mockResolvedValue({ agents: [{ key: 'imago', pageId: 'imago-1', title: 'Imago' }], recorded: true });
  request.tier = undefined;
  request.userAgent = null;
});

type ShellProps = ComponentProps<typeof ShellComponent>;
type Wrapped = ReactElement<{ children?: ReactNode }>;
const wrappers = (node: ReactNode): Wrapped[] => (isValidElement<{ children?: ReactNode }>(node) ? [node, ...wrappers(node.props.children)] : []);
const providersOf = (node: ReactNode) => wrappers(node).map((element) => element.type);
/** The Shell element the layout renders, inside its providers. */
const shellIn = async (layout: (props: { children: ReactNode }) => Promise<ReactNode>) => {
  const shell = wrappers(await layout({ children: 'route' })).at(-1);
  if (shell === undefined) throw new Error('the layout rendered no element');
  return shell as ReactElement<ShellProps>;
};

/** What that Shell's first paint is given: the element around the chat's agents. */
const firstPaintIn = async (layout: (props: { children: ReactNode }) => Promise<ReactNode>) =>
  wrappers(await layout({ children: 'route' })).at(-3)?.props as unknown as FirstPaintProps;

describe('the (shell) layout', () => {
  test('mounts the shell behind the auth gate', async () => {
    getViewer.mockResolvedValue(viewer);
    const { default: ShellLayout } = await import('./layout');
    const element = await shellIn(ShellLayout);
    const { Shell } = await import('@/imago/ui/frame/shell/shell');
    const { ImagoSWRProvider } = await import('@/imago/api/swr-provider');
    const { RealtimeProvider } = await import('@/imago/realtime/realtime-provider');
    const { NativeBootstrap } = await import('@/imago/lib/native/native-bootstrap');
    const { RetainedProvider } = await import('@/imago/retained-adapters/retained-provider');
    const { FirstPaint } = await import('@/imago/ui/frame/viewport/first-paint');
    const { KnownAgents } = await import('@/imago/ui/chat/use-chat-data/known-agents');
    const { ReloadForNewPerson } = await import('@/imago/lib/auth/reload-for-new-person');

    assert({
      given: 'the providers that need a signed-in viewer',
      should: 'nest them around the shell: one cache, then whom the page is for, then the socket that fetches its token through it, then the native app, then what the first paint is drawn from and whom the chat is with',
      actual: providersOf(await ShellLayout({ children: 'route' })),
      expected: [ImagoSWRProvider, ReloadForNewPerson, RealtimeProvider, NativeBootstrap, RetainedProvider, FirstPaint, KnownAgents, Shell],
    });
    getViewer.mockClear();
    getHomeDrive.mockClear();
    listAccessibleDrives.mockClear();
    await shellIn(ShellLayout);

    assert({
      given: 'a signed-in viewer',
      should: 'resolve the viewer, their Home drive and their drives, then render the one Shell around the route',
      actual: [
        getViewer.mock.calls.length,
        getHomeDrive.mock.calls,
        listAccessibleDrives.mock.calls,
        element.type === Shell,
        element.props.homeDriveId,
        element.props.children,
      ],
      expected: [1, [['user-1']], [[viewer.actor]], true, 'home-1', 'route'],
    });

    assert({
      given: 'the viewer’s drive rows',
      should: 'hand the shell only each drive’s id, name, kind and mark, never its prompt',
      actual: element.props.initialDrives,
      expected: [
        { id: 'd-alpha', name: 'Alpha', kind: 'STANDARD', avatarUrl: null, color: null, orgId: null },
        { id: 'home-1', name: 'Home', kind: 'HOME', avatarUrl: null, color: null, orgId: null },
      ],
    });
  });

  test('a viewer without a Home drive yet', async () => {
    getViewer.mockResolvedValue(viewer);
    getHomeDrive.mockResolvedValue(null);
    const { default: ShellLayout } = await import('./layout');
    const element = await shellIn(ShellLayout);

    assert({
      given: 'no Home drive (before the backfill reaches the viewer)',
      should: 'still render the shell, with no Home drive for the rail',
      actual: element.props.homeDriveId,
      expected: null,
    });
  });

  test('the frame the first paint is drawn for', async () => {
    getViewer.mockResolvedValue(viewer);
    const { default: ShellLayout } = await import('./layout');
    const served = async (tier: string | undefined, userAgent: string | null) => {
      request.tier = tier;
      request.userAgent = userAgent;
      return (await firstPaintIn(ShellLayout)).tier;
    };
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';

    assert({
      given: 'the iOS app’s first visit, an iPhone that was on its side last time, and one nothing is known of',
      should: 'serve the phone frame, the remembered one and desktop',
      actual: [await served(undefined, iphone), await served('desktop', iphone), await served(undefined, null)],
      expected: ['phone', 'desktop', 'desktop'],
    });
  });

  test('the viewer’s Imago agents', async () => {
    getViewer.mockResolvedValue(viewer);
    const { default: ShellLayout } = await import('./layout');
    const agents = async () => (wrappers(await ShellLayout({ children: 'route' })).at(-2) as ReactElement<KnownAgentsProps>).props.agents;
    const known = await agents();
    readBuiltinAgents.mockResolvedValue({ agents: [{ key: 'imago', pageId: null, title: 'Imago' }], recorded: false });
    const none = await agents();
    readBuiltinAgents.mockRejectedValue(new Error('database away'));

    assert({
      given: 'an account with its Imago, one without, and a failed read',
      should: 'hand the chat the first, and leave the client to ask for the others',
      actual: [known, none, await agents()],
      expected: [[{ key: 'imago', pageId: 'imago-1', title: 'Imago' }], null, null],
    });
  });

  test('no valid session', async () => {
    getViewer.mockRejectedValue(redirect);
    const { default: ShellLayout } = await import('./layout');
    let thrown: unknown;
    try {
      await ShellLayout({ children: 'route' });
    } catch (error) {
      thrown = error;
    }

    assert({
      given: 'getViewer() redirecting to sign-in',
      should: 'render no shell, look up no drive and let the redirect through',
      actual: [thrown, getHomeDrive.mock.calls.length, listAccessibleDrives.mock.calls.length],
      expected: [redirect, 0, 0],
    });
  });
});

describe('the drive gate', () => {
  const gate = async (driveId: string) => {
    const { default: DriveLayout } = await import('./d/[driveId]/layout');
    return DriveLayout({ children: 'route', params: Promise.resolve({ driveId }) });
  };

  test('a drive the viewer can open', async () => {
    getViewer.mockResolvedValue(viewer);
    getUserDriveAccess.mockResolvedValue(true);

    assert({
      given: 'a drive the access check allows',
      should: 'ask about that drive for that viewer and render the route',
      actual: [await gate('d-alpha'), getUserDriveAccess.mock.calls],
      expected: ['route', [[viewer.actor, 'd-alpha']]],
    });
  });

  test('a drive the viewer cannot open', async () => {
    getViewer.mockResolvedValue(viewer);
    getUserDriveAccess.mockResolvedValue(false);
    const element = await gate('d-secret');
    const html = renderToStaticMarkup(element);

    assert({
      given: 'a drive the access check refuses (or one that does not exist)',
      should: 'render the not-found object, with the way back to Home, instead of the route',
      actual: [
        html.includes('data-not-found'),
        html.includes('Drive not found'),
        html.includes('href="/home-1"'),
        html.includes('route'),
        html.includes('d-secret'),
      ],
      expected: [true, true, true, false, false],
    });
  });

  test('no valid session', async () => {
    getViewer.mockRejectedValue(redirect);
    const thrown = await gate('d-alpha').then(
      () => null,
      (error: unknown) => error,
    );

    assert({
      given: 'getViewer() redirecting to sign-in',
      should: 'check no access and let the redirect through',
      actual: [thrown, getUserDriveAccess.mock.calls.length],
      expected: [redirect, 0],
    });
  });
});

describe('the stage routes', () => {
  test('every stage route lives under the one shell', () => {
    const pages = files(appDir)
      .filter((path) => path.endsWith('/page.tsx'))
      .map((path) => relative(appDir, path))
      .sort();

    assert({
      given: 'the app directory',
      should: 'put every page inside (shell), so no navigation leaves the layout, except the bare /d redirect and the 404 for unclaimed paths',
      actual: pages.filter(path => path !== 'd/page.tsx' && path !== '[[...missing]]/page.tsx' && !path.startsWith('(shell)/')),
      expected: [],
    });
  });

  test('native object routes keep the page gate and native dispatch', async () => {
    getViewer.mockResolvedValue(viewer);
    const { default: FilesPage } = await import('./d/[driveId]/files/[pageId]/page');
    const element = await FilesPage(props()) as ReactElement<{ children: ReactElement<{ children: ReactElement }> }>;
    assert({ given: 'a files object route', should: 'keep the permission-filtered page gate', actual: element.type === PageObject, expected: true });
    const { default: ChannelPage } = await import('./d/[driveId]/messages/[pageId]/page');
    const channel = await ChannelPage(props());
    assert({ given: 'a channel object route', should: 'use native dispatch behind the same page gate', actual: channel.type === PageObject, expected: true });
    const fileObject = element.props.children;
    assert({ given: 'the file content slot', should: 'keep folders and native page dispatch', actual: fileObject.type === FileObject, expected: true });
  });

  test('every route keeps the auth gate', async () => {
    getViewer.mockRejectedValue(redirect);
    const thrown = await Promise.all(
      routes.map(async (route) => {
        const { default: Page } = await route.load();
        return Page(props()).then(
          () => null,
          (error: unknown) => error,
        );
      }),
    );

    assert({
      given: 'no valid session on each stage route',
      should: 'render nothing and let the sign-in redirect through',
      actual: thrown,
      expected: routes.map(() => redirect),
    });
  });
});

describe('an open task list or task', () => {
  test('renders the task object for the viewer', async () => {
    getViewer.mockResolvedValue(viewer);
    const { default: Page } = await loadTaskPage();
    const element = await Page(props());
    const { TaskObject } = await import('@/imago/ui/tasks/task-object/task-object');

    assert({
      given: '/[driveId]/tasks/[pageId] for a signed-in viewer',
      should: 'open the list or task named by the awaited params, saving views under the viewer',
      actual: [
        getViewer.mock.calls.length,
        element !== null && typeof element === 'object' && 'type' in element ? element.type === TaskObject : false,
        element !== null && typeof element === 'object' && 'props' in element ? element.props : null,
      ],
      expected: [1, true, { driveId: 'drive-1', pageId: 'page-1', viewerId: 'user-1' }],
    });
  });

  test('keeps the auth gate', async () => {
    getViewer.mockRejectedValue(redirect);
    const { default: Page } = await loadTaskPage();
    const thrown = await Page(props()).then(
      () => null,
      (error: unknown) => error,
    );

    assert({
      given: 'no valid session',
      should: 'render nothing and let the sign-in redirect through',
      actual: thrown,
      expected: redirect,
    });
  });
});

describe('no loading boundary above the shell', () => {
  test('the frame never blanks between routes', () => {
    const boundaries = files(appDir)
      .filter((path) => /\/loading\.(tsx|ts|jsx|js)$/.test(path))
      .map((path) => relative(appDir, path));

    assert({
      given: 'the app directory',
      should: 'have no loading.tsx at the root or the shell group, which would replace the frame with a fallback',
      actual: [boundaries.filter((path) => !path.includes('/') || path.startsWith('(shell)/loading')), existsSync(join(shellDir, 'layout.tsx'))],
      expected: [[], true],
    });
  });
});
