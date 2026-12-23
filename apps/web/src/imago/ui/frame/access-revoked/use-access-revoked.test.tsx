// @vitest-environment jsdom
import { act, createElement as h, type ReactElement } from 'react';
import useSWR, { SWRConfig } from 'swr';
import useSWRInfinite from 'swr/infinite';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ApiError } from '@/imago/api/errors';
import { signalAccess } from '@/imago/lib/access-signals';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import { fakeRealtime } from '../../test-support/fake-realtime';
import { useRetainedChatSelection } from '@/imago/retained-adapters/session-selection';
import { RECENTS } from '../../files/recents/recents';
import { createInitialState } from '../../store/state';
import { getUiState, setUiState } from '../../store/store';
import { dispatch, transactions } from '../../store/transactions';
import { mount, unmountAll } from '../../test-support/dom';
import { stageFor } from '../stage/stage';

const seams = vi.hoisted(() => ({
  replace: vi.fn(),
  toast: vi.fn(),
  success: vi.fn(),
  copy: vi.fn(async (_text: string) => true),
  removeDrive: vi.fn(),
  apiFetch: vi.fn(),
}));
vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => ({ replace: seams.replace }) }));
vi.mock('sonner', () => ({ toast: { error: seams.toast, success: seams.success } }));
vi.mock('@/imago/api/swr-provider', () => ({ useApiClient: () => ({ apiFetch: seams.apiFetch }) }));
vi.mock('@/imago/retained/components/ai/shared/chat/copy-text', () => ({ copyText: seams.copy }));
vi.mock('@/imago/retained/hooks/useDrive', () => ({
  useDriveStore: { getState: () => ({ removeDrive: seams.removeDrive }) },
}));

const { REJOIN_DELAY_MS, useAccessRevoked } = await import('./use-access-revoked');
const { trackOpenPages } = await import('./open-pages');
const { useConversationMessagesStore } = await import('@/imago/retained/stores/useConversationMessagesStore');
const { useDocumentManagerStore } = await import('@/imago/retained/stores/useDocumentManagerStore');

const HOME = { id: 'home-1', name: 'Home', kind: 'HOME' };
const LAUNCH = { id: 'drive-1', name: 'Launch', kind: 'STANDARD' };
const PLAN = { id: 'page-1', title: 'Plan', type: 'DOCUMENT', driveId: 'drive-1' };
const NOTES = { id: 'page-2', title: 'Notes', type: 'DOCUMENT', driveId: 'drive-1' };
const DIARY = { id: 'page-9', title: 'Diary', type: 'DOCUMENT', driveId: 'home-1' };
const PAGES = [PLAN, NOTES, DIARY];

/** The server: what the viewer has now. Every question the hook asks is answered from here. */
const server = { drives: [HOME, LAUNCH], pages: PAGES, failure: null as Error | null, driveFailure: null as Error | null, trashed: [] as object[], asked: [] as string[] };

const answer = async (path: string): Promise<unknown> => {
  server.asked.push(path);
  if (server.failure) throw server.failure;
  if (path === '/api/drives') return server.drives;
  const [, , , id, sub] = path.split('/');
  if (path.startsWith('/api/drives/') && sub === undefined) {
    const drive = [...server.drives, ...server.trashed].find((entry) => 'id' in entry && entry.id === id);
    if (drive === undefined) throw server.driveFailure ?? new ApiError({ status: 403, code: null, message: 'Access denied' });
    return drive;
  }
  if (path.startsWith('/api/drives/')) return server.pages.filter((page) => page.driveId === id);
  if (path.startsWith('/api/user/')) return server.pages;
  const page = server.pages.find((entry) => entry.id === id);
  if (sub === 'permissions') return { canView: page !== undefined };
  if (page === undefined) throw new ApiError({ status: 403, code: null, message: 'Forbidden' });
  return page;
};
const takeDrive = (id: string) => {
  server.drives = server.drives.filter((drive) => drive.id !== id);
  server.pages = server.pages.filter((page) => page.driveId !== id);
};
const takePage = (id: string) => {
  server.pages = server.pages.filter((page) => page.id !== id);
};

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });

/** The shell at an address, with a view on every page `views` names (a tab, a Console pane) and its lists. */
const open = async (pathname: string, views: readonly string[] = ['page-1']) => {
  const realtime = fakeRealtime();
  const stage = stageFor(pathname);
  const lists = ['/api/drives', '/api/drives/drive-1/pages', '/api/user/favorites', RECENTS];
  const seen: Record<string, unknown> = {};
  let refresh = async (): Promise<unknown> => undefined;
  const View = ({ path }: { path: string }): ReactElement | null => {
    const read = useSWR<unknown>(path);
    seen[path] = read.data;
    if (path === '/api/drives') refresh = () => read.mutate();
    return null;
  };
  const Probe = () => {
    useAccessRevoked(stage, 'home-1');
    return null;
  };
  // The lists that cross drives or page through the server, as the chat column and Tasks read them.
  const reads = { conversations: 0, tasks: 0 };
  const Lists = () => {
    useSWRInfinite((page: number) => (page === 0 ? ['imago:agent-conversations', 'agent-1', page] : null), async () => ++reads.conversations);
    useSWR(['imago:drive-tasks', { driveId: null }, 'first'], async () => ++reads.tasks);
    return null;
  };
  const paths = [...lists, ...views.map((id) => `/api/pages/${id}`)];
  mount(
    h(SWRConfig, { value: { provider: () => new Map(), use: [trackOpenPages], fetcher: seams.apiFetch, dedupingInterval: 0, shouldRetryOnError: false } },
      h(RealtimeProvider, { client: realtime.client, children: [h(Probe, { key: 'shell' }), h(Lists, { key: 'lists' }), ...paths.map((path) => h(View, { path, key: path }))] })),
  );
  await settle();
  server.asked = [];
  const revoke = async (...payloads: unknown[]) => {
    for (const payload of payloads) realtime.emit('access_revoked', payload);
    await settle();
  };
  const rooms = () => realtime.live().flatMap((socket) => socket.emitted).map(([event, id]) => `${String(event)} ${String(id)}`);
  const refreshDrives = () => act(async () => void (await refresh()));
  return { revoke, realtime, rooms, reads, refreshDrives, shown: (path: string) => seen[path] };
};

const type = (pageId: string, content: string) => {
  const store = useDocumentManagerStore.getState();
  store.upsertDocument(pageId, '<p>Saved</p>', 'html', 1);
  store.updateDocument(pageId, { content, isDirty: true });
};

const messages = () => seams.toast.mock.calls.map(([message]) => message);
const places = () => seams.replace.mock.calls.map(([href]) => href);

const removed = (room: string, metadata: object) => ({ room, reason: 'member_removed', metadata });
const pageRevoked = (room = 'page-1', pageId = 'page-1') => ({ room, reason: 'permission_revoked', metadata: { pageId } });

/** Inside the shell. The bare root is not: going there takes the shell down, and every message with it. */
const HOME_ADDRESS = '/home-1?scope=all';

const LOST_LAUNCH = 'You no longer have access to “Launch”';
const LOST_PLAN = 'You no longer have access to “Plan”';

beforeEach(() => {
  vi.clearAllMocks();
  seams.apiFetch.mockImplementation(answer);
  Object.assign(server, { drives: [HOME, LAUNCH], pages: PAGES, failure: null, driveFailure: null, trashed: [], asked: [] });
  useDocumentManagerStore.getState().clearAllDocuments();
  setUiState(createInitialState());
  useRetainedChatSelection.getState().select(null);
});
afterEach(unmountAll);

describe('useAccessRevoked()', () => {
  test('the rooms it listens in', async () => {
    const view = await open('/drive-1/files/page-1', ['page-1', 'page-2']);
    assert({
      given: 'a drive with one page in the middle and another in a tab',
      should: 'join the drive’s room and the quiet room of each page',
      actual: view.rooms(),
      expected: ['join_drive drive-1', 'join_activity_page page-1', 'join_activity_page page-2'],
    });
  });

  test('removed from the open drive', async () => {
    const view = await open('/drive-1/files/page-1');
    takeDrive('drive-1');
    await view.revoke(
      removed('drive:drive-1', { driveId: 'drive-1' }),
      removed('activity:drive:drive-1', { driveId: 'drive-1' }),
      removed('page-1', { pageId: 'page-1' }),
    );
    assert({
      given: 'one event per room for a drive the viewer was removed from',
      should: 'say so once, naming the drive, go to the Home drive once, and drop it from the list and the screen',
      actual: [messages(), places(), view.shown('/api/drives'), view.shown('/api/pages/page-1')],
      expected: [[LOST_LAUNCH], [HOME_ADDRESS], [HOME], undefined],
    });
    assert({
      given: 'the same drive',
      should: 'ask again for the lists that name pages of every drive',
      actual: [view.shown('/api/user/favorites'), view.shown(RECENTS)],
      expected: [[DIARY], [DIARY]],
    });
    await view.revoke(removed('session:w1', { driveId: 'drive-1' }));
    assert({
      given: 'another of its rooms, later',
      should: 'add nothing',
      actual: messages(),
      expected: [LOST_LAUNCH],
    });
  });

  test('removed while only the page room was joined', async () => {
    const view = await open('/drive-1/files/page-1');
    takeDrive('drive-1');
    await view.revoke(removed('page-1', { pageId: 'page-1' }));
    assert({
      given: 'a removal that names only a page',
      should: 'treat it as losing the drive that page is in',
      actual: [messages(), places()],
      expected: [[LOST_LAUNCH], [HOME_ADDRESS]],
    });
  });

  test('removed from a drive that is not open', async () => {
    const view = await open('/home-1/files', []);
    takeDrive('drive-1');
    await view.revoke(removed('drive:drive-1', { driveId: 'drive-1' }));
    assert({
      given: 'a removal from another drive',
      should: 'say so and stay where the viewer is',
      actual: [messages(), places()],
      expected: [[LOST_LAUNCH], []],
    });
  });

  test('removed as a member, but still let in to a page', async () => {
    const view = await open('/drive-1/files/page-1', ['page-1', 'page-2']);
    takePage('page-2');
    await view.revoke(removed('drive:drive-1', { driveId: 'drive-1' }));
    await view.revoke(removed('activity:drive:drive-1', { driveId: 'drive-1' }));
    assert({
      given: 'a removal from a drive the viewer still reaches through one page',
      should: 'keep the drive and that page, and report only the page that went',
      actual: [messages(), places()],
      expected: [['You no longer have access to “Notes”'], []],
    });
  });

  test('losing the open page', async () => {
    const view = await open('/drive-1/files/page-1');
    takePage('page-1');
    await view.revoke(pageRevoked(), pageRevoked('activity:page:page-1'), pageRevoked('conv:c1'));
    await view.revoke(pageRevoked('conv:c2'));
    assert({
      given: 'one event per room for a page the server no longer lets the viewer read',
      should: 'say so once and return to the drive’s pages',
      actual: [messages(), places()],
      expected: [[LOST_PLAN], ['/drive-1/files']],
    });
    assert({
      given: 'the same page',
      should: 'drop it, and ask again for the lists that named it',
      actual: [view.shown('/api/pages/page-1'), view.shown('/api/drives/drive-1/pages'), view.shown('/api/user/favorites'), view.shown(RECENTS)],
      expected: [undefined, [NOTES], [NOTES, DIARY], [NOTES, DIARY]],
    });
  });

  test('losing the only page shared from a drive', async () => {
    const view = await open('/drive-1/files/page-1');
    takeDrive('drive-1');
    await view.revoke(pageRevoked());
    assert({
      given: 'a page grant that was also the viewer’s way in to the drive',
      should: 'go to the Home drive, not to a drive they cannot open',
      actual: [messages(), places()],
      expected: [[LOST_LAUNCH], [HOME_ADDRESS]],
    });
  });

  test('losing a page open in a tab or a Console pane', async () => {
    const view = await open('/drive-1/agents', ['page-1', 'page-9']);
    takePage('page-1');
    await view.revoke(pageRevoked('activity:page:page-1'));
    assert({
      given: 'a page shown somewhere other than the main view',
      should: 'say so, drop it there, and leave the viewer where they are',
      actual: [messages(), places(), view.shown('/api/pages/page-1'), view.shown('/api/pages/page-9')],
      expected: [[LOST_PLAN], [], undefined, DIARY],
    });
  });

  test('losing one of several ways to read the page', async () => {
    const view = await open('/drive-1/files/page-1');
    await view.revoke(pageRevoked());
    assert({
      given: 'a revoked grant on a page the viewer can still read another way',
      should: 'leave the page open and say nothing',
      actual: [messages(), places(), view.shown('/api/pages/page-1')],
      expected: [[], [], PLAN],
    });
  });

  test.each([
    ['a server error', new ApiError({ status: 500, code: null, message: 'Oops' })],
    ['no network', new TypeError('Failed to fetch')],
    ['an organization asking for a sign-in', new ApiError({ status: 403, code: 'org_reauthentication_required', message: 'Sign in' })],
  ])('a check answered by %s', async (given, failure) => {
    const view = await open('/drive-1/files/page-1');
    server.failure = failure;
    await view.revoke(pageRevoked(), removed('drive:drive-1', { driveId: 'drive-1' }));
    assert({
      given,
      should: 'not take it for lost access',
      actual: [messages(), places(), view.shown('/api/pages/page-1')],
      expected: [[], [], PLAN],
    });
  });

  test.each([
    ['an organization asking for a sign-in', new ApiError({ status: 403, code: 'org_reauthentication_required', message: 'Sign in' })],
    ['a server error', new ApiError({ status: 500, code: null, message: 'Oops' })],
  ])('a drive missing from the list because of %s', async (given, failure) => {
    const view = await open('/drive-1/files/page-1');
    type('page-1', '<p>More</p>');
    // The list leaves out a drive whose organization wants a new sign-in, and says nothing of it.
    server.drives = [HOME];
    server.driveFailure = failure;
    view.realtime.emit('disconnect', 'transport close');
    view.realtime.emit('connect');
    await settle();
    await view.revoke(removed('drive:drive-1', { driveId: 'drive-1' }));
    assert({
      given,
      should: 'not take it for lost access: the page, its unsaved text and the place stay',
      actual: [messages(), places(), view.shown('/api/pages/page-1'), useDocumentManagerStore.getState().documents.get('page-1')?.isDirty],
      expected: [[], [], PLAN, true],
    });
  });

  test('a drive moved to the trash', async () => {
    const view = await open('/drive-1/files/page-1');
    // The list drops it, but asked for by name it still answers, and so do its pages.
    server.drives = [HOME];
    server.trashed = [{ ...LAUNCH, isTrashed: true }];
    await view.revoke(removed('drive:drive-1', { driveId: 'drive-1' }));
    assert({
      given: 'the open drive trashed by someone else',
      should: 'say it is no longer available and go to the Home drive',
      actual: [messages(), places(), view.shown('/api/drives')],
      expected: [['“Launch” is no longer available'], [HOME_ADDRESS], [HOME]],
    });
  });

  test('a drive whose list was read again during the check', async () => {
    const view = await open('/drive-1/files/page-1');
    server.drives = [HOME];
    server.trashed = [{ ...LAUNCH, isTrashed: true }];
    let answerDrive = (): void => {};
    seams.apiFetch.mockImplementation((path: string) =>
      path === '/api/drives/drive-1' ? new Promise((resolve) => { answerDrive = () => resolve(answer(path)); }) : answer(path));
    await view.revoke(removed('drive:drive-1', { driveId: 'drive-1' }));
    await view.refreshDrives();
    const unlisted = view.shown('/api/drives');
    answerDrive();
    await settle();
    assert({
      given: 'the refetch dropping the drive before the check ends',
      should: 'still name it',
      actual: [unlisted, messages()],
      expected: [[HOME], ['“Launch” is no longer available']],
    });
  });

  test('a drive lost again after coming back, its list already read again', async () => {
    const view = await open('/drive-1/files/page-1');
    const trash = async () => {
      server.drives = [HOME];
      server.trashed = [{ ...LAUNCH, isTrashed: true }];
      // The list is read again before the event arrives, as a deleted drive's is.
      await view.refreshDrives();
      type('page-1', '<p>More</p>');
      await view.revoke(removed('drive:drive-1', { driveId: 'drive-1' }));
      const said = [messages()[0], places()];
      vi.clearAllMocks();
      return said;
    };
    const first = await trash();
    server.drives = [HOME, LAUNCH];
    await view.refreshDrives();
    const second = await trash();
    assert({
      given: 'a drive trashed, restored and trashed again',
      should: 'name it and leave it both times',
      actual: [first, second],
      expected: [['“Launch” is no longer available', [HOME_ADDRESS]], ['“Launch” is no longer available', [HOME_ADDRESS]]],
    });
  });

  test('one drive lost and another waiting for a sign-in', async () => {
    const DOCS = { id: 'drive-2', name: 'Docs', kind: 'STANDARD' };
    const SPEC = { id: 'page-3', title: 'Spec', type: 'DOCUMENT', driveId: 'drive-2' };
    server.drives = [HOME, LAUNCH, DOCS];
    server.pages = [...PAGES, SPEC];
    const view = await open('/home-1/files', ['page-1', 'page-3']);
    takeDrive('drive-1');
    server.drives = [HOME];
    seams.apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/drives/drive-2') throw new ApiError({ status: 403, code: 'org_reauthentication_required', message: 'Sign in' });
      return answer(path);
    });
    view.realtime.emit('disconnect', 'transport close');
    view.realtime.emit('connect');
    await settle();
    assert({
      given: 'both missing from the list when the connection returns',
      should: 'report and unlist only the lost one',
      actual: [messages(), view.shown('/api/drives')],
      expected: [[LOST_LAUNCH], [HOME, DOCS]],
    });
  });

  test('the tabs of what was lost', async () => {
    const paths = ['/home-1/files/page-9', '/drive-1/files/page-1', '/drive-1/files/page-2', '/drive-1/agents'];
    const tabs = () => getUiState().resources.openTabs.map((tab) => tab.path);
    const view = await open('/home-1/files/page-9', ['page-1', 'page-2', 'page-9']);
    act(() => dispatch(transactions.setTabs, paths.map((path) => ({ id: path, path, back: [], forward: [] }))));
    takePage('page-1');
    await view.revoke(pageRevoked());
    assert({
      given: 'a lost page open in a background tab',
      should: 'close that tab only',
      actual: tabs(),
      expected: ['/home-1/files/page-9', '/drive-1/files/page-2', '/drive-1/agents'],
    });
    takeDrive('drive-1');
    await view.revoke(removed('drive:drive-1', { driveId: 'drive-1' }));
    assert({ given: 'then its drive lost', should: 'close the rest of its tabs', actual: tabs(), expected: ['/home-1/files/page-9'] });
  });

  test('a second revocation while the first is being checked', async () => {
    const view = await open('/drive-1/files/page-1');
    let answerFirst = (_page: unknown): void => {};
    seams.apiFetch.mockImplementationOnce(() => new Promise((resolve) => { answerFirst = resolve; }));
    await view.revoke(pageRevoked());
    takePage('page-1');
    await view.revoke(pageRevoked());
    answerFirst(PLAN);
    await settle();
    assert({
      given: 'an answer that was given before the second one took effect',
      should: 'ask again, and find the page lost',
      actual: [messages(), places()],
      expected: [[LOST_PLAN], ['/drive-1/files']],
    });
  });

  test('text that was not saved', async () => {
    const view = await open('/drive-1/files/page-1');
    type('page-1', '<p>Ship it</p><p>today</p>');
    takePage('page-1');
    await view.revoke(pageRevoked());
    const [title, options] = seams.toast.mock.calls.find(([message]) => message !== LOST_PLAN) ?? [];
    const kept = { preventDefault: vi.fn() };
    seams.copy.mockResolvedValueOnce(false);
    options?.action.onClick(kept);
    await settle();
    const failed = [messages().at(-1), seams.success.mock.calls.length];
    options?.action.onClick(kept);
    await settle();
    assert({
      given: 'a document with text the server never got, on a page that was lost',
      should: 'say so until dismissed, and let go of the document',
      actual: [title, options?.duration, useDocumentManagerStore.getState().documents.has('page-1')],
      expected: ['Your last changes to “Plan” weren’t saved', Infinity, false],
    });
    assert({
      given: 'Copy text, refused by the browser and then allowed',
      should: 'keep the message for another try, copying the words both times',
      actual: [failed, seams.copy.mock.calls, seams.success.mock.calls[0]?.[0], kept.preventDefault.mock.calls.length],
      expected: [['The text could not be copied. Try again.', 0], [['Ship it\ntoday'], ['Ship it\ntoday']], 'Text copied', 2],
    });
  });

  test('unsaved text in a lost drive', async () => {
    const view = await open('/drive-1/files/page-1', ['page-1', 'page-2', 'page-9']);
    for (const id of ['page-1', 'page-2', 'page-9']) type(id, '<p>More</p>');
    takeDrive('drive-1');
    await view.revoke(removed('drive:drive-1', { driveId: 'drive-1' }));
    assert({
      given: 'unsaved text on two pages of a lost drive and one of another',
      should: 'offer back each of the two and leave the other being edited',
      actual: [messages(), useDocumentManagerStore.getState().documents.get('page-9')?.isDirty],
      expected: [[LOST_LAUNCH, 'Your last changes to “Plan” weren’t saved', 'Your last changes to “Notes” weren’t saved'], true],
    });
  });

  test('a refused save', async () => {
    const view = await open('/drive-1/files/page-1');
    type('page-1', '<p>More</p>');
    act(() => void signalAccess({ kind: 'save-refused', pageId: 'page-1' }));
    await settle();
    assert({
      given: 'a save refused on a page the viewer can still read',
      should: 'offer the text back, and leave it and the page on screen',
      actual: [messages(), places(), view.shown('/api/pages/page-1'), useDocumentManagerStore.getState().documents.get('page-1')?.isDirty],
      expected: [['Your last changes to “Plan” weren’t saved'], [], PLAN, true],
    });
    vi.clearAllMocks();
    takePage('page-1');
    act(() => void signalAccess({ kind: 'save-refused', pageId: 'page-1' }));
    await settle();
    assert({
      given: 'a save refused because the page is gone, with no event',
      should: 'say both and leave the page',
      actual: [messages(), places()],
      expected: [[LOST_PLAN, 'Your last changes to “Plan” weren’t saved'], ['/drive-1/files']],
    });
  });

  test('access lost while disconnected', async () => {
    const view = await open('/drive-1/files/page-1', ['page-1', 'page-9']);
    view.realtime.emit('connect');
    await settle();
    const first = server.asked.length;
    view.realtime.emit('disconnect', 'transport close');
    takePage('page-1');
    await settle();
    const offline = messages();
    view.realtime.emit('connect');
    await settle();
    assert({
      given: 'the first connection, then a page taken away while the connection was down',
      should: 'ask nothing at first, then find the loss on reconnecting',
      actual: [first, offline, messages(), places()],
      expected: [0, [], [LOST_PLAN], ['/drive-1/files']],
    });
  });

  test('the drive lost while disconnected', async () => {
    const view = await open('/drive-1/members', []);
    view.realtime.emit('disconnect', 'transport close');
    takeDrive('drive-1');
    view.realtime.emit('connect');
    await settle();
    assert({
      given: 'a drive taken away while the connection was down',
      should: 'find it on reconnecting',
      actual: [messages(), places()],
      expected: [[LOST_LAUNCH], [HOME_ADDRESS]],
    });
  });

  test('a connection realtime closed itself', async () => {
    const view = await open('/drive-1/files/page-1');
    const connect = vi.spyOn(view.realtime.live()[0]!, 'connect');
    view.realtime.live()[0]!.connected = false;
    vi.useFakeTimers();
    const pass = () => act(async () => { await vi.advanceTimersByTimeAsync(REJOIN_DELAY_MS + 10); });
    view.realtime.emit('disconnect', 'io server disconnect');
    await pass();
    const nothingLost = connect.mock.calls.length;
    takePage('page-1');
    view.realtime.emit('disconnect', 'io server disconnect');
    await pass();
    vi.useRealTimers();
    assert({
      given: 'realtime closing the connection, first with nothing lost and then over a lost page',
      should: 'open it again only for the second',
      actual: [nothingLost, connect.mock.calls.length],
      expected: [0, 1],
    });
  });

  test('losing a shared conversation', async () => {
    const messagesOf = (id: string) => useConversationMessagesStore.getState().getEntry(id).messages.length;
    for (const id of ['c1', 'c2']) {
      const store = useConversationMessagesStore.getState();
      store.applyLoad(id, store.startLoad(id), [{ id: `${id}-m`, role: 'user', parts: [{ type: 'text', text: 'Hi' }] }]);
    }
    const view = await open('/drive-1/files/page-1');
    await view.revoke({ room: 'conv:c1', reason: 'conversation_unshared' });
    assert({
      given: 'a conversation its owner stopped sharing, open here',
      should: 'say so, clear its messages, and keep the page and the other conversation',
      actual: [messages(), messagesOf('c1'), messagesOf('c2'), places()],
      expected: [['This conversation is no longer shared with you'], 0, 1, []],
    });
  });

  test('the unshared conversation open in the chat column', async () => {
    const column = () => {
      const { chatConversationId, chatNew } = getUiState().resources;
      return { chatConversationId, chatNew, selected: useRetainedChatSelection.getState().selection?.conversationId ?? null };
    };
    const select = (conversationId: string) =>
      useRetainedChatSelection.getState().select({ sessionId: null, conversationId, agentId: 'agent-1', driveId: 'drive-1', isReadOnly: true });
    const view = await open('/drive-1/files/page-1');
    act(() => { dispatch(transactions.openConversation, 'c2'); select('c2'); });
    await view.revoke({ room: 'conv:c1', reason: 'conversation_unshared' });
    assert({
      given: 'another conversation unshared',
      should: 'leave the column where it is, and read the conversation lists again',
      actual: [column(), view.reads.conversations],
      expected: [{ chatConversationId: 'c2', chatNew: false, selected: 'c2' }, 2],
    });
    await view.revoke({ room: 'conv:c2', reason: 'conversation_unshared' });
    assert({
      given: 'the conversation in the column unshared',
      should: 'open a new chat, so the next message is not sent to it',
      actual: column(),
      expected: { chatConversationId: null, chatNew: true, selected: null },
    });
  });

  test('a lost drive in the chat column and the lists that cross drives', async () => {
    const view = await open('/drive-1/files/page-1');
    act(() => useRetainedChatSelection.getState().select({ sessionId: 's1', conversationId: 'c1', agentId: 'agent-1', driveId: 'drive-1', isReadOnly: false }));
    takeDrive('drive-1');
    await view.revoke(removed('drive:drive-1', { driveId: 'drive-1' }));
    assert({
      given: 'a chat of the lost drive in the column',
      should: 'let go of it, and ask again for the conversations (whose refusal drops the agent) and everyone’s tasks',
      actual: [useRetainedChatSelection.getState().selection, view.reads],
      expected: [null, { conversations: 2, tasks: 2 }],
    });
  });

  test('a lost agent page in the chat column', async () => {
    const view = await open('/drive-1/files/page-1');
    act(() => useRetainedChatSelection.getState().select({ sessionId: null, conversationId: 'c1', agentId: 'page-1', driveId: 'drive-1', isReadOnly: false }));
    takePage('page-1');
    await view.revoke(pageRevoked());
    assert({
      given: 'a chat with the agent whose page was lost',
      should: 'let go of it, and ask again for the conversations',
      actual: [useRetainedChatSelection.getState().selection, view.reads.conversations],
      expected: [null, 2],
    });
  });

  test('events with nothing for the shell to do', async () => {
    const view = await open('/drive-1/files/page-1');
    await view.revoke({ room: 'page-1', reason: 'conversation_unshared' }, null, 'nonsense', { room: 'x' });
    assert({
      given: 'malformed payloads',
      should: 'ask nothing and do nothing',
      actual: [messages(), places(), server.asked],
      expected: [[], [], []],
    });
  });
});
