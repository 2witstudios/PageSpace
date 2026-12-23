// @vitest-environment jsdom
import { act, useState } from 'react';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { click, mount, unmountAll } from '../../test-support/dom';
import { fakeWeb, type FakeRoute } from '../../test-support/fake-web';
import useSWR from 'swr';
import { PageObject, pageEdgeOf } from './page-object';
import { RECENTS } from '../recents/recents';

afterEach(unmountAll);

const PAGE = 'GET /api/pages/p1';
const VIEW = 'POST /api/pages/p1/view';

const page = (overrides: Record<string, unknown> = {}): FakeRoute => () =>
  Response.json({ id: 'p1', title: 'Notes', type: 'DOCUMENT', driveId: 'd1', isTrashed: false, ...overrides });

const show = (routes: Record<string, FakeRoute>) => {
  const web = fakeWeb(routes);
  const container = mount(
    <ImagoSWRProvider client={web.client}>
      <PageObject driveId="d1" pageId="p1">
        <p data-page-content="">the page</p>
      </PageObject>
    </ImagoSWRProvider>,
  );
  return { web, container };
};

const settle = (check: () => void): Promise<void> => act(() => vi.waitFor(check, { timeout: 1000, interval: 5 }));

const notFound = (container: HTMLElement) => {
  const object = container.querySelector('[data-not-found]');
  return [object?.querySelector('h2')?.textContent, object?.querySelector('a')?.getAttribute('href'), object?.querySelector('a')?.textContent];
};

describe('PageObject', () => {
  test('a page of this drive', async () => {
    const { container } = show({ [PAGE]: page() });
    await settle(() => {
      if (!container.querySelector('[data-page-content]')) throw new Error('not shown');
    });
    assert({
      given: 'a page the viewer can open, in the drive the address names',
      should: 'show the object’s content and no edge state',
      actual: [container.querySelector('[data-not-found], [data-error]'), container.textContent],
      expected: [null, 'the page'],
    });
  });

  test('the view of an opened page (IMX-3.20)', async () => {
    const TREE = '/api/drives/d1/pages';
    const tree = [{ id: 'folder', hasChanges: true, children: [{ id: 'p1', hasChanges: true, children: [] }] }];
    let recents = 0;
    let dots: unknown;
    const Sidebar = () => {
      useSWR(RECENTS);
      const { data } = useSWR<typeof tree>(TREE);
      dots = data?.map((node) => [node.hasChanges, node.children[0].hasChanges]);
      return null;
    };
    const web = fakeWeb({
      [PAGE]: page(),
      [VIEW]: () => Response.json({ success: true }),
      [`GET ${RECENTS}`]: () => { recents += 1; return Response.json({ recents: [] }); },
      [`GET ${TREE}`]: () => Response.json(tree),
    });

    mount(<ImagoSWRProvider client={web.client}><Sidebar /><PageObject driveId="d1" pageId="p1"><p>the page</p></PageObject></ImagoSWRProvider>);
    await settle(() => {
      if (recents < 2) throw new Error('Recents not read again');
    });
    assert({
      given: 'a changed page opened with the sidebar showing',
      should: 'record one view, read Recents again and clear that page’s dot alone',
      actual: [web.writes().map(({ method, url }) => `${method} ${url}`), dots],
      expected: [[VIEW], [[true, false]]],
    });
  });

  describe('a tree still being read when the view is recorded (IMX-3.20)', () => {
    const TREE = '/api/drives/d1/pages';
    type Row = { readonly id: string; readonly hasChanges: boolean };

    /** A server whose tree answers what it knew when asked, `held` until released. */
    const slowTree = () => {
      let viewed = false;
      let recents = 0;
      let release = (): void => {};
      const state = { ids: ['p1'], hold: false };
      const web = fakeWeb({
        [PAGE]: page(),
        [VIEW]: () => { viewed = true; return Response.json({ success: true }); },
        [`GET ${RECENTS}`]: () => { recents += 1; return Response.json({ recents: [] }); },
        [`GET ${TREE}`]: async () => {
          const rows: Row[] = state.ids.map((id) => ({ id, hasChanges: id === 'p1' && !viewed }));
          if (state.hold) {
            state.hold = false;
            await new Promise<void>((resolve) => { release = resolve; });
          }
          return Response.json(rows);
        },
      });
      return { web, state, release: () => release(), recents: () => recents };
    };

    const mountTree = (web: ReturnType<typeof fakeWeb>) => {
      const seen: { rows?: Row[]; reread?: () => void; open?: () => void } = {};
      const App = ({ opened }: { readonly opened: boolean }) => {
        const [open, setOpen] = useState(opened);
        useSWR(RECENTS);
        const { data, mutate } = useSWR<Row[]>(TREE);
        seen.rows = data;
        seen.reread = () => void mutate();
        seen.open = () => setOpen(true);
        return open ? <PageObject driveId="d1" pageId="p1"><p>the page</p></PageObject> : null;
      };
      return { seen, show: (opened: boolean) => mount(<ImagoSWRProvider client={web.client}><App opened={opened} /></ImagoSWRProvider>) };
    };

    const viewRecorded = (server: ReturnType<typeof slowTree>) => settle(() => {
      if (server.recents() < 2) throw new Error('view not recorded');
    });
    const quiet = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 30); }));

    test('its first read', async () => {
      const server = slowTree();
      server.state.hold = true;
      const { seen, show: showTree } = mountTree(server.web);
      showTree(true);
      await viewRecorded(server);
      server.release();
      await quiet();
      assert({
        given: 'a changed page opened on a reload, its view recorded before the slow tree arrives',
        should: 'show the tree without that page’s dot',
        actual: seen.rows,
        expected: [{ id: 'p1', hasChanges: false }],
      });
    });

    test('a read again after someone adds a page', async () => {
      const server = slowTree();
      const { seen, show: showTree } = mountTree(server.web);
      showTree(false);
      await settle(() => {
        if (seen.rows === undefined) throw new Error('no tree');
      });
      server.state.ids = ['p1', 'new'];
      server.state.hold = true;
      act(() => seen.reread?.());
      act(() => seen.open?.());
      await viewRecorded(server);
      server.release();
      await quiet();
      assert({
        given: 'a page opened while the tree is being read again for a new page',
        should: 'show the new page and clear the opened one’s dot',
        actual: seen.rows,
        expected: [{ id: 'p1', hasChanges: false }, { id: 'new', hasChanges: false }],
      });
    });
  });

  test('a page that is not shown, or whose view is refused', async () => {
    const refused = show({ [PAGE]: page({ isTrashed: true }), [VIEW]: () => Response.json({ success: true }) });
    await settle(() => {
      if (!refused.container.querySelector('[data-not-found]')) throw new Error('not yet');
    });
    const failed = show({ [PAGE]: page(), [VIEW]: () => Response.json({ error: 'Failed' }, { status: 500 }) });
    await settle(() => {
      if (failed.web.writes().length === 0) throw new Error('not yet');
    });
    assert({
      given: 'a trashed page, then a view the server could not record',
      should: 'record nothing for the first, and still show the second',
      actual: [refused.web.writes().length, failed.container.textContent],
      expected: [0, 'the page'],
    });
  });

  test('while it loads', () => {
    const { container } = show({ [PAGE]: () => new Promise<Response>(() => {}) });
    assert({
      given: 'a page still on its way',
      should: 'say it is loading, and show nothing of the page yet',
      actual: [container.querySelector('[role="status"]')?.textContent, container.querySelector('[data-page-content]')],
      expected: ['Loading page…', null],
    });
  });

  test('ids that name nothing the viewer can open here', async () => {
    const cases: readonly [string, FakeRoute][] = [
      ['an unknown id (404)', () => Response.json({ error: 'Page not found' }, { status: 404 })],
      ['a page the viewer may not view (403)', () => Response.json({ error: 'You do not have permission' }, { status: 403 })],
      ['a page of another drive', page({ driveId: 'd2' })],
      ['a trashed page', page({ isTrashed: true })],
    ];
    const actual: unknown[] = [];
    for (const [name, route] of cases) {
      const { container } = show({ [PAGE]: route });
      await settle(() => {
        if (!container.querySelector('[data-not-found]')) throw new Error(`${name}: no not-found`);
      });
      actual.push([name, ...notFound(container), container.querySelector('[data-page-content]')]);
      unmountAll();
    }
    assert({
      given: 'a 404, a 403, a page of another drive and a trashed page',
      should: 'each draw the same not-found object with a way back to the drive’s files',
      actual,
      expected: cases.map(([name]) => [name, 'Page not found', '/d1/files', 'Back to Pages', null]),
    });
  });

  test('a page that will not load, then loads', async () => {
    let calls = 0;
    const { container, web } = show({
      [PAGE]: (request) => {
        calls += 1;
        return calls === 1 ? Response.json({ error: 'syntax error at or near "FROM"' }, { status: 500 }) : page()(request);
      },
    });
    await settle(() => {
      if (!container.querySelector('[role="alert"] button')) throw new Error('no retry');
    });
    const alert = container.querySelector('[role="alert"]');
    const failed = [alert?.querySelector('h2')?.textContent, alert?.textContent?.includes('syntax')];
    click(alert?.querySelector('button') as HTMLButtonElement);
    await settle(() => {
      if (!container.querySelector('[data-page-content]')) throw new Error('not reloaded');
    });
    assert({
      given: 'a 500 with server text, then Try again',
      should: 'draw the retryable error without that text, then the page SWR loads on retry',
      actual: [failed, web.count(PAGE), container.querySelector('[role="alert"]')],
      expected: [['Could not load this page', false], 2, null],
    });
  });
});

describe('pageEdgeOf()', () => {
  test('an answer imago cannot read as a page', () => {
    assert({
      given: 'a null body and a page with no drive',
      should: 'be not-found rather than drawing a page it cannot place',
      actual: [pageEdgeOf(null, undefined, 'd1'), pageEdgeOf({ id: 'p1' }, undefined, 'd1')],
      expected: ['not-found', 'not-found'],
    });
  });
});
