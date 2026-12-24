// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { SWRConfig } from 'swr';
import { mount, press, unmountAll } from '../../test-support/dom';
import { stageFor } from '../stage/stage';
import { DRIVES } from './drives';
import { HomeDriveProvider } from './home-drive-context';
import { scopeDriveOf } from './section-scope';
import { ScopeSwitch } from './scope-switch';
import { getUiState } from '../../store/store';
import { dispatch, transactions } from '../../store/transactions';

const push = vi.hoisted(() => vi.fn());
vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => ({ push }) }));

beforeEach(() => {
  push.mockClear();
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});
afterEach(unmountAll);

const show = (path: string) => {
  const stage = stageFor(path);
  return mount(
    <SWRConfig value={{ fallback: { [DRIVES]: [
      { id: 'home', name: 'Home', kind: 'HOME' },
      { id: 'd1', name: 'Alpha', kind: 'STANDARD' },
    ] } }}>
      <HomeDriveProvider value="home"><ScopeSwitch stage={stage} driveId={scopeDriveOf(stage)} /></HomeDriveProvider>
    </SWRConfig>,
  ).querySelector<HTMLButtonElement>('button')!;
};

const pick = (trigger: HTMLElement, label: string) => {
  press(trigger, 'Enter');
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((row) => row.textContent === label);
  expect(item).toBeDefined();
  act(() => item?.click());
};

test.each([
  ['/home/calendar/view', 'All drives', '/home/calendar/view?scope=all', true],
  ['/home/calendar/view?scope=all', 'Home', '/home/calendar/view', true],
  ['/home/calendar/view', 'Home', undefined, false],
])('on %s, picking %s folds a floating Imago only when the scope changes', (path, label, href, folded) => {
  dispatch(transactions.unfoldImago, undefined);
  pick(show(path), label);
  expect([push.mock.lastCall?.[0], getUiState().resources.imagoFolded]).toEqual([href, folded]);
});

test('shows the current scope and navigates in both directions', () => {
  const drive = show('/d1/tasks/task-a');
  expect(drive.getAttribute('aria-label')).toBe('Showing Alpha');
  pick(drive, 'All drives');
  expect(push).toHaveBeenLastCalledWith('/home/tasks?scope=all');
  unmountAll();
  const all = show('/home/tasks?scope=all');
  expect(all.getAttribute('aria-label')).toBe('Showing all drives');
  pick(all, 'Home');
  expect(push).toHaveBeenLastCalledWith('/home/tasks');
});
