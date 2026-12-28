// @vitest-environment jsdom
import { act, useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import type { TreePage } from '@/hooks/usePageTree';
import { createEmptySheet, serializeSheetContent } from '@pagespace/lib/sheets/sheet';
import { useDocumentManagerStore } from '@/stores/useDocumentManagerStore';
import { mount, unmountAll } from '../../test-support/dom';
import { fakeWeb } from '../../test-support/fake-web';
import { PageTextShownProvider } from '../../chat/chat-after-page';
import { PageObject } from '../page-object/page-object';
import { CanvasPage } from './canvas-page';
import { CodePage } from './code-page';
import { DocumentPage } from './document-page';
import { SheetPage } from './sheet-page';

const PAGE = '/api/pages/p1';
const server = vi.hoisted(() => ({ type: 'DOCUMENT', text: '', revision: 0, asked: 0 }));
const answer = () => {
  server.asked += 1;
  return Response.json({ id: 'p1', title: 'Notes', type: server.type, driveId: 'd1', isTrashed: false, content: server.text, contentMode: 'html', contentRevision: server.revision });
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
const socket = vi.hoisted(() => {
  const heard = new Map<string, Set<(...args: unknown[]) => void>>();
  const fake = {
    id: 'mine', connected: true, emit: () => {}, connect: () => {}, disconnect: () => {},
    on: (name: string, run: (...args: unknown[]) => void) => heard.set(name, (heard.get(name) ?? new Set()).add(run)),
    off: (name: string, run: (...args: unknown[]) => void) => heard.get(name)?.delete(run),
  };
  return { heard, client: { socket: () => fake, disconnect: () => {} } };
});
vi.mock('@/hooks/useSocket', () => ({ useSocket: () => socket.client.socket() }));
vi.mock('@/hooks/usePermissions', () => ({ usePermissions: () => ({ permissions: { canEdit: true } }) }));
vi.mock('@/components/editors/RichEditor', async () => {
  const { useEffect } = await import('react');
  const editor = { isDestroyed: true, isFocused: false, on: () => {}, off: () => {} };
  function Text({ value, onEditorChange }: { value: string; onEditorChange?: (made: object) => void }) {
    useEffect(() => onEditorChange?.(editor), [onEditorChange]);
    return <div data-text="">{value}</div>;
  }
  return { default: Text };
});
vi.mock('@/components/editors/MonacoEditor', () => ({ default: () => null }));
vi.mock('@/components/layout/middle-content/content-header/PublishControls', () => ({ default: () => null }));
vi.mock('@/imago/retained-adapters/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useParams: () => ({ driveId: 'd1' }), useRouter: () => ({ push: () => {}, replace: () => {} }), usePathname: () => '/', useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/imago/retained-adapters/theme', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: null, isAuthenticated: false }) }));
vi.mock('@/hooks/usePageTree', () => ({ usePageTree: () => ({ tree: [] }) }));
vi.mock('@/components/editors/Toolbar', () => ({ default: () => null }));
vi.mock('@/components/layout/middle-content/content-header/EditableTitle', () => ({ EditableTitle: () => <h1>Notes</h1> }));

/** Waits in short steps: React draws what arrived at the end of each `act`. */
const settle = async (check: () => boolean): Promise<void> => {
  for (let tries = 0; tries < 200 && !check(); tries += 1) await act(() => new Promise((resolve) => { setTimeout(resolve, 5); }));
  if (!check()) throw new Error('never settled');
};

const drawn = (root: HTMLElement): string | null => root.querySelector('[data-text]')?.textContent ?? null;

const VIEWS = { DOCUMENT: DocumentPage, CODE: CodePage, CANVAS: CanvasPage, SHEET: SheetPage };
const pageOf = (type: string) => ({ id: 'p1', title: 'Notes', type, driveId: 'd1' }) as unknown as TreePage;

let show: (shown: boolean) => void = () => {};
/** What the text on screen was each time the view said it is showing. */
const told: (string | null)[] = [];
const onText = (): void => { told.push(drawn(document.body)); };
/** The page in the app's one cache, which outlives it: `show` closes and reopens it. */
function App({ client, type }: { readonly client: ReturnType<typeof fakeWeb>['client']; readonly type: keyof typeof VIEWS }) {
  const View = VIEWS[type];
  const [shown, setShown] = useState(true);
  show = setShown;
  return (
    <ImagoSWRProvider client={client}>
      <RealtimeProvider client={socket.client}>
      <PageTextShownProvider value={onText}>
        {shown ? <PageObject driveId="d1" pageId="p1"><View page={pageOf(type)} driveId="d1" pageId="p1" /></PageObject> : null}
      </PageTextShownProvider>
      </RealtimeProvider>
    </ImagoSWRProvider>
  );
}

const open = (type: keyof typeof VIEWS = 'DOCUMENT') => mount(<App type={type} client={fakeWeb({ [`GET ${PAGE}`]: answer, [`POST ${PAGE}/view`]: () => Response.json({}) }).client} />);

// Read once here, so no test waits for the views' files themselves.
beforeAll(async () => {
  await Promise.all([import('@/components/layout/middle-content/page-views/document/DocumentView'), import('@/components/layout/middle-content/page-views/code/CodePageView'), import('@/components/layout/middle-content/page-views/canvas/CanvasPageView'), import('@/components/layout/middle-content/page-views/sheet/SheetView')]);
}, 60_000);

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.assign(server, { type: 'DOCUMENT', text: '<p>first</p>', revision: 1, asked: 0 });
  code.ready = new Promise((resolve) => { code.arrive = resolve; });
  useDocumentManagerStore.getState().clearAllDocuments();
});

afterEach(() => {
  vi.restoreAllMocks();
  unmountAll();
  vi.unstubAllGlobals();
  socket.heard.clear();
  told.length = 0;
});

describe('opening a document', () => {
  test('back after a lost connection', async () => {
    code.arrive();
    const root = open();
    await settle(() => drawn(root) === '<p>first</p>');
    const tell = (event: string) => act(() => { for (const run of [...(socket.heard.get(event) ?? [])]) run(); });
    tell('disconnect');
    Object.assign(server, { text: '<p>changed while away</p>', revision: 2 });
    tell('connect');
    await settle(() => drawn(root) === '<p>changed while away</p>');
    assert({
      given: 'a document changed while its socket was down, then the same socket connecting again',
      should: 'draw the new text from one more request',
      actual: server.asked,
      expected: 2,
    });
  });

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

  test('its text on screen', async () => {
    const root = open();
    await settle(() => server.asked === 1);
    const before = [...told];
    code.arrive();
    await settle(() => told.length > 0);
    assert({ given: 'a document whose view is still to come', should: 'say its text is showing once it is, and only once', actual: [before, told, drawn(root)], expected: [[], ['<p>first</p>'], '<p>first</p>'] });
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

describe('opening the other pages with text', () => {
  test('their requests', async () => {
    const counts: Record<string, readonly (number | undefined)[]> = {};
    for (const type of ['CODE', 'CANVAS', 'SHEET'] as const) {
      Object.assign(server, { type, text: type === 'SHEET' ? serializeSheetContent(createEmptySheet()) : 'first', asked: 0 });
      code.ready = Promise.resolve();
      useDocumentManagerStore.getState().clearAllDocuments();
      open(type);
      await settle(() => useDocumentManagerStore.getState().activeDocumentId === 'p1');
      // Long enough for a second request to have gone out.
      await act(() => new Promise((resolve) => { setTimeout(resolve, 30); }));
      const held = useDocumentManagerStore.getState().getDocument('p1');
      counts[type] = [server.asked, held?.contentRevision, held?.content === server.text ? 1 : 0];
      unmountAll();
    }
    assert({
      given: 'a code page, a canvas and a sheet opened for the first time',
      should: 'hold each one\u2019s text and revision from the one answer',
      actual: counts,
      expected: { CODE: [1, 1, 1], CANVAS: [1, 1, 1], SHEET: [1, 1, 1] },
    });
  });
});
