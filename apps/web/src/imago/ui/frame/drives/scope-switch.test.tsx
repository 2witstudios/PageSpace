// @vitest-environment jsdom
import { act, useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { SWRConfig } from 'swr';
import { mount, press, unmountAll } from '../../test-support/dom';
import { stageFor } from '../stage/stage';
import { DRIVES } from './drives';
import { HomeDriveProvider } from './home-drive-context';
import { scopeDriveOf } from './section-scope';
import { BrowsingScopeProvider } from './browsing-scope';
import { PlaceDrive, ScopeSwitch } from './scope-switch';
import { getUiState } from '../../store/store';
import { dispatch, transactions } from '../../store/transactions';

const push = vi.hoisted(() => vi.fn());
const at = vi.hoisted(() => ({ path: '/' }));
vi.mock('@/imago/routing/navigation', () => ({
  useRouter: () => ({ push }),
  usePathname: () => at.path.split('?')[0],
  useSearchParams: () => new URLSearchParams(at.path.split('?')[1]),
}));
vi.mock('@/imago/retained/components/layout/navbar/DriveSwitcherDialog', () => ({ default: ({ open }: { open: boolean }) => (open ? <div data-picker="" /> : null) }));

beforeEach(() => {
  push.mockClear();
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});
afterEach(unmountAll);

const Head = ({ place }: { readonly place: boolean }) => {
  const stage = stageFor(at.path);
  return place ? <PlaceDrive stage={stage} /> : <ScopeSwitch stage={stage} driveId={scopeDriveOf(stage)} />;
};
const tree = (place = false) => (
  <SWRConfig value={{ fallback: { [DRIVES]: [
    { id: 'home', name: 'Home', kind: 'HOME' },
    { id: 'd1', name: 'Alpha', kind: 'STANDARD', lastAccessedAt: '2026-12-01T00:00:00Z' },
    { id: 'd2', name: 'Beta', kind: 'STANDARD', lastAccessedAt: '2026-12-02T00:00:00Z' },
  ] } }}>
    <HomeDriveProvider value="home"><BrowsingScopeProvider><Head place={place} /></BrowsingScopeProvider></HomeDriveProvider>
  </SWRConfig>
);
const show = (path: string, place = false) => {
  at.path = path;
  return mount(tree(place)).querySelector<HTMLButtonElement>('button')!;
};

test.each([
  ['a drive', '/d1/tasks/task-a', 'Showing Alpha', 'Switch to all drives', '/home/tasks?scope=all'],
  ['All drives', '/home/tasks?scope=all', 'Showing all drives', 'Switch to Beta', '/d2/tasks?scope=drive%3Ad2'],
  ["Home's calendar", '/home/calendar/view', 'Showing Home', 'Switch to all drives', '/home/calendar/view?scope=all'],
])('with %s chosen, one press goes to the other, and folds a floating Imago', (_, path, name, title, href) => {
  dispatch(transactions.unfoldImago, undefined);
  const chip = show(path);
  expect([chip.getAttribute('aria-label'), chip.title]).toEqual([name, title]);
  act(() => chip.click());
  expect([push.mock.lastCall?.[0], getUiState().resources.imagoFolded]).toEqual([href, true]);
});

test('from All drives it goes back to the drive last chosen, not the one opened most recently', () => {
  at.path = '/d1/files';
  let arrive = () => {};
  const App = () => {
    const [, again] = useState(0);
    arrive = () => again((count) => count + 1);
    return tree();
  };
  const host = mount(<App />);
  at.path = '/home/files?scope=all';
  act(() => arrive());
  expect(host.querySelector('button')?.title).toBe('Switch to Alpha');
});

test('the arrow opens the picker the drive tile opens', () => {
  show('/d1/files');
  act(() => document.querySelector<HTMLButtonElement>('[aria-label="Choose a drive"]')?.click());
  expect(document.querySelector('[data-picker]')).not.toBeNull();
  expect(push).not.toHaveBeenCalled();
});

test('a one-drive place names its drive, and picking another names no choice', () => {
  const trigger = show('/home/members/all?scope=all', true);
  expect(trigger.getAttribute('aria-label')).toBe('Drive: Home');
  press(trigger, 'Enter');
  const options = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
  expect(options.map((option) => option.textContent)).toEqual(['Home', 'Alpha', 'Beta']);
  act(() => options[1]?.click());
  // No `scope`: the router keeps the viewer's own.
  expect(push).toHaveBeenLastCalledWith('/d1/members');
});
