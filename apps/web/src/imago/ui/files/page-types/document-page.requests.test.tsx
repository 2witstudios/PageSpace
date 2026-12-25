// @vitest-environment jsdom
import { act, useState } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import type { TreePage } from '@/hooks/usePageTree';
import { useDocumentManagerStore } from '@/stores/useDocumentManagerStore';
import { mount, unmountAll } from '../../test-support/dom';
import { fakeWeb } from '../../test-support/fake-web';
import { PageObject } from '../page-object/page-object';
import { DocumentPage } from './document-page';

const PAGE = '/api/pages/p1';
const server = vi.hoisted(() => ({ text: '', revision: 0, asked: 0 }));
const answer = () => {
  server.asked += 1;
  return Response.json({ id: 'p1', title: 'Notes', type: 'DOCUMENT', driveId: 'd1', isTrashed: false, content: server.text, contentMode: 'html', contentRevision: server.revision });
};

// The view's own requests go out here, the page object's through the provider's client: both count.
vi.mock('@/lib/auth/auth-fetch', async (original) => ({
  ...(await original<typeof import('@/lib/auth/auth-fetch')>()),
  fetchWithAuth: async (url: string) => (url === PAGE ? answer() : Response.json({})),
}));
// The view's code arrives when a test says so.
const code = vi.hoisted(() => ({ arrive: () => {}, ready: Promise.resolve() }));
vi.mock('next/dynamic', async () => {
  const { useEffect, useState } = await import('react');
  return {
    default: (load: () => Promise<{ default: React.ComponentType<object> }>) => function Lazy(props: object) {
      const [View, setView] = useState<React.ComponentType<object> | null>(null);
      useEffect(() => { void code.ready.then(load).then((module) => setView(() => module.default)); }, []);
      return View === null ? null : <View {...props} />;
    },
  };
});
const socket = vi.hoisted(() => ({ heard: new Map<string, Set<(event: object) => void>>() }));
vi.mock('@/imago/retained/hooks/useSocket', () => {
  const fake = {
    id: 'mine', connected: true, emit: () => {},
    on: (name: string, run: (event: object) => void) => socket.heard.set(name, (socket.heard.get(name) ?? new Set()).add(run)),
    off: (name: string, run: (event: object) => void) => socket.heard.get(name)?.delete(run),
  };
  return { useSocket: () => fake };
});
vi.mock('@/imago/retained/hooks/usePermissions', () => ({ usePermissions: () => ({ permissions: { canEdit: true } }) }));
vi.mock('@/imago/retained/components/editors/RichEditor', () => ({ default: ({ value }: { value: string }) => <div data-text="">{value}</div> }));
vi.mock('@/imago/retained/components/editors/Toolbar', () => ({ default: () => null }));
vi.mock('@/imago/retained/components/layout/middle-content/content-header/EditableTitle', () => ({ EditableTitle: () => <h1>Notes</h1> }));

/** Waits in short steps: React draws what arrived at the end of each `act`. */
const settle = async (check: () => boolean): Promise<void> => {
  for (let tries = 0; tries < 200 && !check(); tries += 1) await act(() => new Promise((resolve) => { setTimeout(resolve, 5); }));
  if (!check()) throw new Error('never settled');
};

const drawn = (root: HTMLElement): string | null => root.querySelector('[data-text]')?.textContent ?? null;

const page = { id: 'p1', title: 'Notes', type: 'DOCUMENT', driveId: 'd1' } as unknown as TreePage;

let show: (shown: boolean) => void = () => {};
/** The page in the app's one cache, which outlives it: `show` closes and reopens it. */
function App({ client }: { readonly client: ReturnType<typeof fakeWeb>['client'] }) {
  const [shown, setShown] = useState(true);
  show = setShown;
  return (
    <ImagoSWRProvider client={client}>
      {shown ? <PageObject driveId="d1" pageId="p1"><DocumentPage page={page} driveId="d1" pageId="p1" /></PageObject> : null}
    </ImagoSWRProvider>
  );
}

const open = () => mount(<App client={fakeWeb({ [`GET ${PAGE}`]: answer, [`POST ${PAGE}/view`]: () => Response.json({}) }).client} />);

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  Object.assign(server, { text: '<p>first</p>', revision: 1, asked: 0 });
  code.ready = new Promise((resolve) => { code.arrive = resolve; });
  useDocumentManagerStore.getState().clearAllDocuments();
});

afterEach(() => {
  vi.restoreAllMocks();
  unmountAll();
  vi.unstubAllGlobals();
  socket.heard.clear();
});

describe('opening a document', () => {
  test('its requests', async () => {
    code.arrive();
    const root = open();
    await settle(() => drawn(root) === '<p>first</p>');
    assert({
      given: 'a document opened for the first time',
      should: 'draw its text from the one answer, with the revision its saves are checked by',
      actual: [server.asked, useDocumentManagerStore.getState().getDocument('p1')?.contentRevision],
      expected: [1, 1],
    });
  });

  test('a change while the view loads', async () => {
    const root = open();
    await settle(() => (socket.heard.get('page:content-updated')?.size ?? 0) > 0);
    Object.assign(server, { text: '<p>second</p>', revision: 2 });
    act(() => socket.heard.get('page:content-updated')?.forEach((run) => run({ pageId: 'p1', socketId: 'theirs' })));
    code.arrive();
    await settle(() => drawn(root) === '<p>second</p>');
    assert({ given: 'text changed after the answer and before the view could hear of it', should: 'ask again and draw the new text', actual: server.asked, expected: 2 });
  });

  test('a view that comes too late', async () => {
    const root = open();
    await settle(() => root.querySelector('[data-text]') === null && server.asked === 1 && (socket.heard.get('page:content-updated')?.size ?? 0) > 0);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 10_001);
    Object.assign(server, { text: '<p>second</p>', revision: 2 });
    code.arrive();
    await settle(() => drawn(root) === '<p>second</p>');
    assert({ given: 'an answer more than ten seconds old', should: 'ask again', actual: server.asked, expected: 2 });
  });

  test('a page opened again', async () => {
    code.arrive();
    const root = open();
    await settle(() => drawn(root) === '<p>first</p>');
    act(() => show(false));
    Object.assign(server, { text: '<p>second</p>', revision: 2, asked: 0 });
    act(() => show(true));
    await settle(() => drawn(root) === '<p>second</p>');
    assert({ given: 'a page the cache still has, changed since', should: 'ask the server and draw the new text', actual: server.asked > 0, expected: true });
  });

  test('unsaved text', async () => {
    const store = useDocumentManagerStore.getState();
    store.upsertDocument('p1', '<p>mine</p>', 'html', 0);
    store.updateDocument('p1', { isDirty: true });
    code.arrive();
    const root = open();
    await settle(() => drawn(root) === '<p>mine</p>' && useDocumentManagerStore.getState().activeDocumentId === 'p1');
    const kept = useDocumentManagerStore.getState().getDocument('p1');
    // Unmounting saves what is unsaved; nothing here should be sent.
    act(() => store.updateDocument('p1', { isDirty: false }));
    assert({
      given: 'a document with unsaved text, made against an older revision',
      should: 'keep the text and that revision, so the save is still checked',
      actual: [kept?.content, kept?.contentRevision, kept?.isDirty],
      expected: ['<p>mine</p>', 0, true],
    });
  });
});
