// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ApiError } from '@/imago/api/errors';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import { fakeRealtime } from '../../test-support/fake-realtime';
import { mount, unmountAll } from '../../test-support/dom';
import { stageFor } from '../stage/stage';

const seams = vi.hoisted(() => ({
  replace: vi.fn(),
  toast: vi.fn(),
  removeDrive: vi.fn(),
  apiFetch: vi.fn(async (_path: string): Promise<unknown> => ({})),
}));
vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => ({ replace: seams.replace }) }));
vi.mock('sonner', () => ({ toast: { error: seams.toast } }));
vi.mock('@/imago/api/swr-provider', () => ({ useApiClient: () => ({ apiFetch: seams.apiFetch }) }));
vi.mock('@/imago/retained/hooks/useDrive', () => ({
  useDriveStore: { getState: () => ({ removeDrive: seams.removeDrive }) },
}));

const { useAccessRevoked } = await import('./use-access-revoked');
const { useConversationMessagesStore } = await import('@/imago/retained/stores/useConversationMessagesStore');

const DRIVES_BODY = [
  { id: 'home-1', name: 'Home', kind: 'HOME' },
  { id: 'drive-1', name: 'Launch', kind: 'STANDARD' },
];

type Cached = { data?: unknown; _k?: unknown };

/** The hook at an address, over a cache holding what the viewer had loaded. */
const open = (pathname: string) => {
  const realtime = fakeRealtime();
  const cache = new Map<string, Cached>(
    Object.entries({
      '/api/drives': DRIVES_BODY,
      '/api/drives/drive-1/pages': [{ id: 'page-1' }],
      '/api/drives/home-1/pages': [{ id: 'page-9' }],
      '/api/pages/page-1': { id: 'page-1', title: 'Plan', driveId: 'drive-1' },
      '/api/pages/page-9': { id: 'page-9', title: 'Diary', driveId: 'home-1' },
    }).map(([key, data]) => [key, { data, _k: key }]),
  );
  const stage = stageFor(pathname);
  const Probe = () => {
    useAccessRevoked(stage, 'home-1');
    return null;
  };
  mount(
    h(SWRConfig, { value: { provider: () => cache } },
      h(RealtimeProvider, { client: realtime.client, children: h(Probe) })),
  );
  const revoke = async (...payloads: unknown[]) => {
    for (const payload of payloads) realtime.emit('access_revoked', payload);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  };
  const loaded = () => [...cache].filter(([, entry]) => entry.data !== undefined).map(([key]) => key);
  return { revoke, loaded, cache };
};

const messages = () => seams.toast.mock.calls.map(([message]) => message);
const places = () => seams.replace.mock.calls.map(([href]) => href);
const gone = () => Promise.reject(new ApiError({ status: 403, code: null, message: 'Forbidden' }));

const removed = (room: string, metadata: object) => ({ room, reason: 'member_removed', metadata });
const pageRevoked = (room = 'page-1') => ({ room, reason: 'permission_revoked', metadata: { pageId: 'page-1' } });

beforeEach(() => {
  vi.clearAllMocks();
  seams.apiFetch.mockImplementation(async () => ({}));
});
afterEach(unmountAll);

describe('useAccessRevoked()', () => {
  test('removed from the open drive', async () => {
    const view = open('/drive-1/files/page-1');
    await view.revoke(
      removed('drive:drive-1', { driveId: 'drive-1' }),
      removed('activity:drive:drive-1', { driveId: 'drive-1' }),
      removed('page-1', { pageId: 'page-1' }),
    );
    assert({
      given: 'one event per room for a drive the viewer was removed from',
      should: 'say so once, naming the drive, and go to the root once',
      actual: [messages(), places()],
      expected: [['You no longer have access to “Launch”'], ['/']],
    });
    assert({
      given: 'the same removal',
      should: 'drop the drive, its lists and its pages, and keep the other drive',
      actual: [view.loaded(), view.cache.get('/api/drives')?.data],
      expected: [['/api/drives', '/api/drives/home-1/pages', '/api/pages/page-9'], [DRIVES_BODY[0]]],
    });
  });

  test('removed while only the page room was joined', async () => {
    const view = open('/drive-1/files/page-1');
    await view.revoke(removed('page-1', { pageId: 'page-1' }));
    assert({
      given: 'a removal that names only a page',
      should: 'treat it as losing the drive that page is in',
      actual: [messages(), places()],
      expected: [['You no longer have access to “Launch”'], ['/']],
    });
  });

  test('removed from a drive that is not open', async () => {
    const view = open('/home-1/files');
    await view.revoke(removed('drive:drive-1', { driveId: 'drive-1' }));
    assert({
      given: 'a removal from another drive',
      should: 'say so and stay where the viewer is',
      actual: [messages(), places()],
      expected: [['You no longer have access to “Launch”'], []],
    });
  });

  test('losing the open page', async () => {
    seams.apiFetch.mockImplementation(gone);
    const view = open('/drive-1/files/page-1');
    await view.revoke(pageRevoked(), pageRevoked('activity:page:page-1'), pageRevoked('conv:c1'));
    assert({
      given: 'one event per room for a page the server no longer lets the viewer read',
      should: 'check once, say so once and return to the drive’s pages',
      actual: [seams.apiFetch.mock.calls.length, messages(), places()],
      expected: [1, ['You no longer have access to “Plan”'], ['/drive-1/files']],
    });
    assert({
      given: 'the same page',
      should: 'drop what was loaded of it',
      actual: view.loaded().includes('/api/pages/page-1'),
      expected: false,
    });
  });

  test('losing one of several ways to read the page', async () => {
    const view = open('/drive-1/files/page-1');
    await view.revoke(pageRevoked());
    assert({
      given: 'a revoked grant on a page the viewer can still read another way',
      should: 'leave the page open and say nothing',
      actual: [messages(), places(), view.loaded().includes('/api/pages/page-1')],
      expected: [[], [], true],
    });
  });

  test('events for rooms that are kicked late', async () => {
    const view = open('/drive-1/files/page-1');
    await view.revoke(removed('drive:drive-1', { driveId: 'drive-1' }));
    await view.revoke(removed('session:w1', { driveId: 'drive-1' }));
    assert({
      given: 'another room of the lost drive, after the drive list has settled',
      should: 'not replace the message with one that cannot name the drive',
      actual: messages(),
      expected: ['You no longer have access to “Launch”'],
    });
    seams.apiFetch.mockImplementation(gone);
    await view.revoke({ ...pageRevoked(), metadata: { pageId: 'page-9' } });
    await view.revoke({ ...pageRevoked('conv:c1'), metadata: { pageId: 'page-9' } });
    assert({
      given: 'another room of a lost page, after it was dropped',
      should: 'not replace the message with one that cannot name the page',
      actual: messages().slice(1),
      expected: ['You no longer have access to “Diary”'],
    });
  });

  test('losing a shared conversation', async () => {
    const messagesOf = (id: string) => useConversationMessagesStore.getState().getEntry(id).messages.length;
    for (const id of ['c1', 'c2']) {
      const store = useConversationMessagesStore.getState();
      store.applyLoad(id, store.startLoad(id), [{ id: `${id}-m`, role: 'user', parts: [{ type: 'text', text: 'Hi' }] }]);
    }
    const view = open('/drive-1/files/page-1');
    await view.revoke({ room: 'conv:c1', reason: 'conversation_unshared' });
    assert({
      given: 'a conversation its owner stopped sharing, open here',
      should: 'say so, clear its messages, and keep the page and the other conversation',
      actual: [messages(), messagesOf('c1'), messagesOf('c2'), places()],
      expected: [['This conversation is no longer shared with you'], 0, 1, []],
    });
  });

  test('events with nothing for the shell to do', async () => {
    const view = open('/drive-1/files/page-1');
    await view.revoke({ room: 'page-1', reason: 'conversation_unshared' }, null, 'nonsense', { room: 'x' });
    assert({
      given: 'malformed payloads',
      should: 'do nothing',
      actual: [messages(), places(), view.loaded().length],
      expected: [[], [], 5],
    });
  });
});
