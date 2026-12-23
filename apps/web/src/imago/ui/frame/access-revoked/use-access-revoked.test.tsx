// @vitest-environment jsdom
import { act, createElement as h, type ReactElement } from 'react';
import useSWR, { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ApiError } from '@/imago/api/errors';
import { signalAccess } from '@/imago/lib/access-signals';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import { fakeRealtime } from '../../test-support/fake-realtime';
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
const server = { drives: [HOME, LAUNCH], pages: PAGES, failure: null as Error | null, asked: [] as string[] };

const answer = async (path: string): Promise<unknown> => {
  server.asked.push(path);
  if (server.failure) throw server.failure;
  if (path === '/api/drives') return server.drives;
  const [, , , id, sub] = path.split('/');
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
  const lists = ['/api/drives', '/api/drives/drive-1/pages', '/api/user/favorites'];
  const seen: Record<string, unknown> = {};
  const View = ({ path }: { path: string }): ReactElement | null => {
    seen[path] = useSWR<unknown>(path).data;
    return null;
  };
  const Probe = () => {
    useAccessRevoked(stage, 'home-1');
    return null;
  };
  const paths = [...lists, ...views.map((id) => `/api/pages/${id}`)];
  mount(
    h(SWRConfig, { value: { provider: () => new Map(), use: [trackOpenPages], fetcher: seams.apiFetch, dedupingInterval: 0, shouldRetryOnError: false } },
      h(RealtimeProvider, { client: realtime.client, children: [h(Probe, { key: 'shell' }), ...paths.map((path) => h(View, { path, key: path }))] })),
  );
  await settle();
  server.asked = [];
  const revoke = async (...payloads: unknown[]) => {
    for (const payload of payloads) realtime.emit('access_revoked', payload);
    await settle();
  };
  const rooms = () => realtime.live().flatMap((socket) => socket.emitted).map(([event, id]) => `${String(event)} ${String(id)}`);
  return { revoke, realtime, rooms, shown: (path: string) => seen[path] };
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

const LOST_LAUNCH = 'You no longer have access to “Launch”';
const LOST_PLAN = 'You no longer have access to “Plan”';

beforeEach(() => {
  vi.clearAllMocks();
  seams.apiFetch.mockImplementation(answer);
  Object.assign(server, { drives: [HOME, LAUNCH], pages: PAGES, failure: null, asked: [] });
  useDocumentManagerStore.getState().clearAllDocuments();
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
      should: 'say so once, naming the drive, go to the root once, and drop it from the list and the screen',
      actual: [messages(), places(), view.shown('/api/drives'), view.shown('/api/pages/page-1')],
      expected: [[LOST_LAUNCH], ['/'], [HOME], undefined],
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
      expected: [[LOST_LAUNCH], ['/']],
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
      actual: [view.shown('/api/pages/page-1'), view.shown('/api/drives/drive-1/pages'), view.shown('/api/user/favorites')],
      expected: [undefined, [NOTES], [NOTES, DIARY]],
    });
  });

  test('losing the only page shared from a drive', async () => {
    const view = await open('/drive-1/files/page-1');
    takeDrive('drive-1');
    await view.revoke(pageRevoked());
    assert({
      given: 'a page grant that was also the viewer’s way in to the drive',
      should: 'go to the root, not to a drive they cannot open',
      actual: [messages(), places()],
      expected: [[LOST_LAUNCH], ['/']],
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
      expected: [[LOST_LAUNCH], ['/']],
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
