// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { createInitialState } from '../../store/state';
import { getUiState, setUiState } from '../../store/store';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import { fakeRealtime } from '../../test-support/fake-realtime';

// The phone drawer with the real section panes in it (Pages, Calendar, Console), tapped while
// the URL is somewhere else: what each pick navigates to is the point, so only their data and
// classic's heavy widgets are stubbed.
const navigation = vi.hoisted(() => ({ pathname: '/drive-1/files/page-1' as string, search: '', pushed: [] as string[], replaced: [] as string[] }));
vi.mock('@/imago/routing/navigation', () => ({
  usePathname: () => navigation.pathname,
  useSearchParams: () => new URLSearchParams(navigation.search),
  useRouter: () => ({ push: (path: string) => navigation.pushed.push(path), replace: (path: string) => navigation.replaced.push(path) }),
}));
vi.mock('@/imago/retained-adapters/retained-provider', () => ({ RetainedSurface: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/imago/retained/components/auth/OrgReauthenticationPrompt', () => ({ OrgReauthenticationPrompt: () => null }));
vi.mock('@/imago/retained/components/orgs/OrgSurfaceBanner', () => ({ OrgSurfaceBanner: () => null }));
vi.mock('@/imago/retained-adapters/running-call', () => ({ CallBarElsewhere: () => null }));
vi.mock('@/imago/ui/components/theme-switcher/theme-switcher', () => ({ ThemeSwitcher: () => null }));
vi.mock('@/imago/ui/components/text-size-switcher/text-size-switcher', () => ({ TextSizeSwitcher: () => null }));
vi.mock('@/imago/retained/components/layout/navbar/DriveSwitcherDialog', () => ({ default: () => null }));
// The drive list the panes read: both drives, page creation allowed.
vi.mock('@/hooks/useDrive', () => {
  const state = { drives: [{ id: 'home-1', name: 'Home' }, { id: 'drive-1', name: 'Alpha' }], fetchDrives: async () => {} };
  return { useDriveStore: <T,>(selector: (value: typeof state) => T): T => selector(state) };
});
// Classic's page tree: one row linking into the drive it was given.
vi.mock('@/imago/retained/components/layout/left-sidebar/page-tree/PageTree', () => ({
  default: ({ driveId }: { driveId: string }) => h('a', { href: `/${driveId}/files/tree-page`, 'data-tree': driveId }, 'Tree page'),
}));
// Classic's agents sidebar: a session row that selects through the agent surface store, as its rows do.
vi.mock('@/imago/retained/components/layout/left-sidebar/AgentsSidebar', async () => {
  const { useAgentSurfaceStore } = await import('@/imago/retained/stores/agents/useAgentSurfaceStore');
  return { default: () => h('button', { type: 'button', 'aria-label': 'Session s1', onClick: () => useAgentSurfaceStore.getState().selectSession('s1') }) };
});
vi.mock('@/imago/ui/chat/chat-pane/chat-pane', () => ({ ChatPane: ({ leading }: { leading?: ReactNode }) => h('aside', { 'aria-label': 'Imago' }, leading) }));
vi.mock('@/imago/ui/chat/chat-history/chat-history', () => ({ ChatHistory: () => h('section', { 'aria-label': 'Chat history' }) }));
vi.mock('@/imago/ui/frame/phone/phone-doc-head', () => ({
  PhoneDocHead: ({ pageId, leading }: { pageId: string; leading?: ReactNode }) => h('header', { 'data-phone-head': pageId }, leading),
}));
vi.mock('@/imago/ui/frame/phone/phone-ask', async () => {
  const actual = await vi.importActual<typeof import('../phone/phone-ask')>('../phone/phone-ask');
  return { ...actual, PhonePageAsk: () => null };
});

const { Shell } = await import('./shell');
const { useAgentSurfaceStore } = await import('@/imago/retained/stores/agents/useAgentSurfaceStore');

let root: Root | null = null;
let container: HTMLElement;
const realtime = fakeRealtime();
const initialDrives = [
  { id: 'home-1', name: 'Home', kind: 'HOME' as const },
  { id: 'drive-1', name: 'Alpha', kind: 'STANDARD' as const },
];

const render = (pathname: string) => {
  navigation.pathname = pathname;
  act(() => {
    root?.render(
      h(RealtimeProvider, {
        client: realtime.client,
        children: h(Shell, { homeDriveId: 'home-1', initialDrives, children: h('p', { 'data-route': '' }, 'route') }),
      }),
    );
  });
};

const drawer = () => container.querySelector<HTMLElement>('[role="dialog"][aria-label="Sidebar"]');
const inDrawer = (label: string) => drawer()?.querySelector<HTMLElement>(`[aria-label^="${label}"]`) ?? null;
const press = (element: HTMLElement | null | undefined) => {
  if (element === null || element === undefined) throw new Error('nothing to press');
  act(() => element.click());
};
const openDrawer = () => press(container.querySelector<HTMLElement>('[data-phone-drawer-opener]'));
/** Links would navigate through Next's router; the specs watch the router calls and the drawer instead. */
const noNavigation = (event: Event) => {
  if (event.target instanceof Element && event.target.closest('a[href]') !== null) event.preventDefault();
};

beforeEach(() => {
  setUiState(createInitialState());
  navigation.search = '';
  navigation.pushed = [];
  navigation.replaced = [];
  localStorage.clear();
  window.matchMedia = ((query: string) => ({
    matches: 390 <= Number(/max-width: ([\d.]+)px/.exec(query)?.[1]),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  document.addEventListener('click', noNavigation, { capture: true });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  document.removeEventListener('click', noNavigation, { capture: true });
  // @ts-expect-error the jsdom default has no matchMedia
  delete window.matchMedia;
});

describe('the phone drawer’s own panes, away from their sections', () => {
  test('Calendar’s Event opens the drive’s calendar screen, not the page’s address', () => {
    render('/drive-1/files/page-1');
    openDrawer();
    press(inDrawer('Calendar'));
    const event = Array.from(drawer()?.querySelectorAll('button') ?? []).find((button) => button.textContent === 'Event');
    press(event);
    assert({
      given: 'Event pressed in the drawer’s Calendar pane while a page is open',
      should: 'push the drive’s calendar screen with the composer, leaving the page’s address alone',
      actual: [navigation.pushed, navigation.replaced],
      expected: [['/drive-1/calendar/view?compose=1'], []],
    });
  });

  test('a Console session on Home opens in Home’s Console, not over the page', () => {
    const pushState = vi.spyOn(window.history, 'pushState').mockImplementation(() => {});
    try {
      render('/home-1/files/page-1');
      openDrawer();
      press(inDrawer('Console'));
      press(inDrawer('Session s1'));
      assert({
        given: 'a session picked in the drawer’s Console (every drive, on Home) while a Home page is open',
        should: 'write the session to Home’s Console route and close the drawer',
        actual: [String(pushState.mock.calls[0]?.[2] ?? ''), getUiState().resources.phoneDrawerOpen],
        expected: ['/d/home-1/agents?workspace=s1', false],
      });
    } finally {
      pushState.mockRestore();
      useAgentSurfaceStore.setState({ driveId: null, consolePath: null, selectedSessionId: null, selectedConversationId: null, selectedAgentId: null });
    }
  });

  test('on a driveless page the drawer stays in All drives, and picking Home narrows it', () => {
    render('/p/page-1');
    openDrawer();
    const home = drawer()?.querySelector<HTMLElement>('a[href="/home-1/files"]');
    const listed = home?.getAttribute('href');
    press(home);
    assert({
      given: 'the drawer opened on /p/page-1, then the tree’s row tapped',
      should: 'offer Home as a drive row and close on the tap',
      actual: [listed, getUiState().resources.phoneDrawerOpen],
      expected: ['/home-1/files', false],
    });
  });

  test('tapping the page already open closes the drawer', () => {
    render('/drive-1/files/tree-page');
    openDrawer();
    press(drawer()?.querySelector<HTMLElement>('[data-tree]'));
    assert({
      given: 'the open page’s own row tapped in the drawer’s tree',
      should: 'close the drawer though the URL does not change',
      actual: [getUiState().resources.phoneDrawerOpen, navigation.pathname],
      expected: [false, '/drive-1/files/tree-page'],
    });
  });
});
