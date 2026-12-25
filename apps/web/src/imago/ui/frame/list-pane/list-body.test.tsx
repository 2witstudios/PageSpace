// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { ListBody, ListScroll } from './list-body';
import { SidebarControlsProvider } from './sidebar-controls';

/** jsdom lays nothing out: the scroller here is as tall as its rows, and clamps as a browser does. */
const clampScrolling = () => {
  const native = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
  const tops = new WeakMap<Element, number>();
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get(this: Element) { return tops.get(this) ?? 0; },
    set(this: Element, value: number) { tops.set(this, Math.min(value, this.querySelectorAll('p').length * 100)); },
  });
  return () => Object.defineProperty(Element.prototype, 'scrollTop', native);
};

const setup = () => {
  const unclamp = clampScrolling();
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const show = (id: string | null, rows: number) => act(async () => {
    root.render(
      <SidebarControlsProvider>
        {id === null ? null : (
          <ListScroll key={id} id={id}>
            <ListBody className="overflow-y-auto">{Array.from({ length: rows }, (_, at) => <p key={at}>row</p>)}</ListBody>
          </ListScroll>
        )}
      </SidebarControlsProvider>,
    );
  });
  const body = () => container.querySelector<HTMLElement>('.overflow-y-auto')!;
  const scrollTo = (top: number) => act(async () => { body().scrollTop = top; body().dispatchEvent(new Event('scroll')); });
  const done = () => { act(() => root.unmount()); container.remove(); unclamp(); };
  return { show, body, scrollTo, done };
};

describe('ListBody', () => {
  test('a list comes back where it was left', async () => {
    const { show, body, scrollTo, done } = setup();
    await show('all:files', 9);
    await scrollTo(420);
    await show('all:tasks', 9);
    const other = body().scrollTop;
    await show('all:files', 9);
    const back = body().scrollTop;
    done();
    assert({ given: 'Pages scrolled, Tasks opened, then Pages again', should: 'start Tasks at its top and return Pages to its place', actual: [other, back], expected: [0, 420] });
  });

  test('rows that arrive late', async () => {
    const { show, body, scrollTo, done } = setup();
    await show('all:files', 9);
    await scrollTo(420);
    await show(null, 0);
    await show('all:files', 0);
    const empty = body().scrollTop;
    await show('all:files', 9);
    const loaded = body().scrollTop;
    done();
    assert({ given: 'the list reopened before its rows have loaded', should: 'reach its place once they are there', actual: [empty, loaded], expected: [0, 420] });
  });

  test('the viewer scrolling first wins', async () => {
    const { show, body, scrollTo, done } = setup();
    await show('all:files', 9);
    await scrollTo(420);
    await show(null, 0);
    await show('all:files', 0);
    await act(async () => { body().dispatchEvent(new Event('touchmove')); });
    await show('all:files', 9);
    const top = body().scrollTop;
    done();
    assert({ given: 'a finger on the list before its rows have loaded', should: 'leave it where the viewer has it', actual: top, expected: 0 });
  });
});
