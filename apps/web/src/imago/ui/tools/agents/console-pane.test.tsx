// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { click, mount, unmountAll } from '@/imago/ui/test-support/dom';

vi.mock('@/imago/retained-adapters/retained-provider', () => ({
  RetainedSurface: ({ children }: { children: ReactNode }) => <div data-retained="">{children}</div>,
}));
vi.mock('@/imago/retained/components/layout/left-sidebar/AgentsSidebar', async () => {
  const { useAgentSurfaceStore: store } = await import('@/imago/retained/stores/agents/useAgentSurfaceStore');
  return {
    default: () => (
      <div data-agents-sidebar="">
        <button type="button" data-row="s1" onClick={() => store.getState().selectSession('s1')} />
        <button type="button" data-row="expand" />
        <button type="button" data-row="end" onClick={() => store.getState().selectSession(null)} />
      </div>
    ),
  };
});

vi.mock('@/imago/retained/components/agents/AgentsPastConversationsList', () => ({
  default: ({ driveId }: { driveId?: string }) => <div data-past={driveId ?? 'all'} />,
}));
const address = vi.hoisted(() => ({ search: '' }));
vi.mock('@/imago/routing/navigation', async (original) => ({
  ...(await original<typeof import('@/imago/routing/navigation')>()),
  useSearchParams: () => new URLSearchParams(address.search),
}));

const { ConsolePane } = await import('./console-pane');
const { useAgentSurfaceStore } = await import('@/imago/retained/stores/agents/useAgentSurfaceStore');
const { getUiState } = await import('../../store/store');
const { dispatch, transactions } = await import('../../store/transactions');

afterEach(() => { unmountAll(); address.search = ''; });

describe('ConsolePane', () => {
  test("is classic's Agents sidebar under the Console head", () => {
    const root = mount(<ConsolePane driveId="d1" close={<button type="button">Close sidebar</button>} />);
    const pane = root.querySelector('section[aria-label="Console: sessions"]');
    assert({
      given: 'the Console tool on a drive',
      should: 'title the pane Console, keep Close sidebar in its head and mount the retained sidebar',
      actual: [
        pane?.querySelector('header')?.textContent,
        pane?.querySelector('[data-retained] [data-agents-sidebar]') !== null,
      ],
      expected: ['ConsoleClose sidebar', true],
    });
  });

  test('lists past conversations while no session is open', () => {
    const past = (search: string, allDrives: boolean, variant: 'list' | 'drawer') => {
      address.search = search;
      return mount(<ConsolePane driveId="d1" close={null} allDrives={allDrives} variant={variant} />)
        .querySelector('[data-past]')?.getAttribute('data-past') ?? null;
    };
    assert({
      given: 'a drive’s Console, All drives, the phone drawer, then an open session',
      should: 'list that drive’s, every drive’s, the drawer’s, and none beside a session',
      actual: [past('', false, 'list'), past('scope=all', true, 'list'), past('', false, 'drawer'), past('workspace=w1&c=c1', false, 'list')],
      expected: ['d1', 'all', 'd1', null],
    });
  });

  test('sets the session store’s drive scope itself, every drive on Home', () => {
    mount(<ConsolePane driveId="d1" close={null} />);
    const drive = useAgentSurfaceStore.getState().driveId;
    unmountAll();
    mount(<ConsolePane driveId="home" close={null} allDrives />);
    assert({
      given: 'a drive’s Console pane, then Home’s, with no route surface mounted (a phone)',
      should: 'scope picks to that drive, then to every drive',
      actual: [drive, useAgentSurfaceStore.getState().driveId],
      expected: ['d1', null],
    });
  });

  test('a click on the session already open folds Imago off it; nothing else does', () => {
    const root = mount(<ConsolePane driveId="d1" close={null} />);
    const folds = (change: () => void) => {
      act(() => useAgentSurfaceStore.getState().selectSession('s1'));
      act(() => dispatch(transactions.unfoldImago, undefined));
      change();
      return getUiState().resources.imagoFolded;
    };
    const row = (name: string) => () => click(root.querySelector(`[data-row="${name}"]`)!);
    assert({
      given: 'session s1 open, then its row, an expander and End clicked, the address read again and the grid selecting',
      should: 'fold Imago for the row alone',
      actual: [
        folds(row('s1')),
        folds(row('expand')),
        folds(row('end')),
        folds(() => act(() => useAgentSurfaceStore.getState().hydrateFromSearch({ search: 'workspace=s1' }))),
        folds(() => act(() => useAgentSurfaceStore.getState().selectConversation({ sessionId: 's1', conversationId: 'c2', agentId: null }))),
      ],
      expected: [true, false, false, false, false],
    });
  });

  test('a selection from the pane closes the phone drawer, even of the session already open', () => {
    mount(<ConsolePane driveId="d1" close={null} />);
    act(() => useAgentSurfaceStore.getState().selectSession('s1'));
    act(() => dispatch(transactions.openPhoneDrawer, undefined));
    const reopened = getUiState().resources.phoneDrawerOpen;
    act(() => useAgentSurfaceStore.getState().selectSession('s1'));
    assert({
      given: 'the drawer reopened over session s1, then s1 picked again (a page or shell row in it)',
      should: 'close the drawer',
      actual: [reopened, getUiState().resources.phoneDrawerOpen],
      expected: [true, false],
    });
  });

  test('a second pane, the phone drawer\u2019s over the Console\u2019s own screen', () => {
    mount(<ConsolePane driveId="d1" allDrives close={null} />);
    act(() => dispatch(transactions.openPhoneDrawer, undefined));
    const container = document.createElement('div');
    const drawer = createRoot(container);
    act(() => drawer.render(<ConsolePane driveId="d1" allDrives variant="drawer" close={null} />));
    const open = getUiState().resources.phoneDrawerOpen;
    act(() => drawer.unmount());
    const kept = useAgentSurfaceStore.getState().consolePath;
    unmountAll();
    assert({
      given: 'the drawer\u2019s pane mounted over the screen\u2019s, then unmounted, then the screen left',
      should: 'leave the drawer open, keep the route picks are written to, and let go of it with the last pane',
      actual: [open, kept, useAgentSurfaceStore.getState().consolePath],
      expected: [true, '/d1/agents', null],
    });
  });
});
