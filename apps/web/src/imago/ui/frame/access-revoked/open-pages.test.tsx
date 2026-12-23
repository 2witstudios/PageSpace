// @vitest-environment jsdom
import { act, createElement as h, useState } from 'react';
import useSWR, { SWRConfig } from 'swr';
import { afterEach, describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { onAccessSignal, type AccessSignal } from '@/imago/lib/access-signals';
import { mount, unmountAll } from '../../test-support/dom';
import { pageIdOfKey, trackOpenPages, useOpenPageIds } from './open-pages';

afterEach(unmountAll);

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

describe('trackOpenPages', () => {
  test('page keys', () => {
    assert({
      given: 'a page key, a sub-resource, a query and a tuple',
      should: 'name the page for the first alone',
      actual: ['/api/pages/p1', '/api/pages/p1/permissions/check', '/api/pages/p1?x=1', ['a', 'p1'], null].map(pageIdOfKey),
      expected: ['p1', null, null, null, null],
    });
  });

  test('views of pages coming and going, and one refused', async () => {
    const signals: AccessSignal[] = [];
    const stop = onAccessSignal((signal) => signals.push(signal));
    let open: readonly string[] = [];
    let show = (_ids: readonly string[]) => {};
    let refetch = () => {};
    let refuse = false;
    const View = ({ id }: { id: string }) => {
      const { data, mutate } = useSWR(`/api/pages/${id}`);
      refetch = () => void mutate();
      return h('p', null, String(data));
    };
    const Views = () => {
      const [ids, setIds] = useState<readonly string[]>(['p1', 'p1', 'p2']);
      show = setIds;
      open = useOpenPageIds();
      return ids.map((id, index) => h(View, { id, key: index }));
    };
    const fetcher = async () => {
      if (refuse) throw new Error('No');
      return 'page';
    };
    mount(h(SWRConfig, { value: { provider: () => new Map(), use: [trackOpenPages], fetcher, dedupingInterval: 0, shouldRetryOnError: false } }, h(Views)));
    await settle();
    const both = open;
    act(() => show(['p1']));
    const one = open;
    const quiet = signals.length;
    refuse = true;
    act(() => refetch());
    await settle();
    act(() => show([]));
    stop();
    assert({
      given: 'a page in two views and another in one, then one view of the first, then none',
      should: 'list each page while any view shows it',
      actual: [both, one, open],
      expected: [['p1', 'p2'], ['p1'], []],
    });
    assert({
      given: 'a page that loaded and was then refused',
      should: 'signal once, and only after the refusal',
      actual: [quiet, signals],
      expected: [0, [{ kind: 'read-refused', pageId: 'p1' }]],
    });
  });
});
