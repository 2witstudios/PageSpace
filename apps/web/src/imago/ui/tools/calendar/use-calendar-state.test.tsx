// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { click, mount, unmountAll } from '../../test-support/dom';
import { useCalendarState } from './use-calendar-state';

const nav = vi.hoisted(() => ({ pathname: '/d1/calendar', search: '', push: vi.fn(), replace: vi.fn() }));

vi.mock('@/imago/routing/navigation', () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace }),
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.search),
}));

afterEach(() => {
  unmountAll();
  nav.pathname = '/d1/calendar';
  nav.search = '';
  nav.push.mockReset();
  nav.replace.mockReset();
});

function PickDate({ driveId }: { readonly driveId?: string }) {
  const { update } = useCalendarState(driveId);
  return (
    <button type="button" onClick={() => update({ date: '2026-10-21' })}>
      Pick
    </button>
  );
}

describe('useCalendarState() update', () => {
  test('from the Calendar pane alone', () => {
    const root = mount(<PickDate />);
    click(root.querySelector('button')!);
    assert({
      given: 'a date picked while only the Calendar pane is open',
      should: 'push the calendar’s screen on that date, so Back returns to the pane',
      actual: [nav.push.mock.calls[0]?.[0], nav.replace.mock.calls.length],
      expected: ['/d1/calendar/view?date=2026-10-21', 0],
    });
  });

  test('on the calendar’s screen', () => {
    nav.pathname = '/d1/calendar/view';
    nav.search = 'view=week';
    const root = mount(<PickDate />);
    click(root.querySelector('button')!);
    assert({
      given: 'a date picked with the calendar already open',
      should: 'replace the address in place, keeping the rest of the query',
      actual: [nav.replace.mock.calls[0]?.[0], nav.push.mock.calls.length],
      expected: ['/d1/calendar/view?view=week&date=2026-10-21', 0],
    });
  });

  test('a date selection keeps All drives through opening and updating the calendar', () => {
    nav.search = 'scope=all';
    const pane = mount(<PickDate driveId="d1" />);
    click(pane.querySelector('button')!);
    expect(nav.push).toHaveBeenCalledWith('/d1/calendar/view?scope=all&date=2026-10-21', { scroll: false });
    unmountAll();

    nav.pathname = '/d1/calendar/view';
    nav.search = 'scope=all&view=week';
    const screen = mount(<PickDate />);
    click(screen.querySelector('button')!);
    expect(nav.replace).toHaveBeenCalledWith('/d1/calendar/view?scope=all&view=week&date=2026-10-21', { scroll: false });
  });

  test('from the pane over another section (the phone drawer)', () => {
    const pushed = ['/d1/files/p1', '/d1/tasks', '/d2/calendar/view'].map((pathname) => {
      nav.pathname = pathname;
      nav.push.mockReset();
      const root = mount(<PickDate driveId="d1" />);
      click(root.querySelector('button')!);
      return nav.push.mock.calls[0]?.[0];
    });
    assert({
      given: 'a date picked in d1\u2019s Calendar pane over a page, over Tasks and over another drive\u2019s calendar',
      should: 'push d1\u2019s calendar screen each time, never an address built from the page in view',
      actual: [pushed, nav.replace.mock.calls.length],
      expected: [['/d1/calendar/view?date=2026-10-21', '/d1/calendar/view?date=2026-10-21', '/d1/calendar/view?date=2026-10-21'], 0],
    });
  });
});
