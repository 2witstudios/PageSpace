// @vitest-environment jsdom
import { act, createElement as h, startTransition, use, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { RouterContext } from 'next/dist/shared/lib/router-context.shared-runtime';
import type { NextRouter } from 'next/router';
import { createInitialState } from '../../store/state';
import { getUiState, setUiState } from '../../store/store';
import { dispatch, transactions } from '../../store/transactions';
import type { Stage } from '../stage/stage';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import { fakeRealtime } from '../../test-support/fake-realtime';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// The URL is the shell's only input besides the store. Next's router is the
// seam: a navigation is a new pathname with the same layout still mounted.
const navigation = vi.hoisted(() => ({ pathname: '/drive-1' as string | null, search: '', pushed: [] as string[] }));
/** Its own suite proves the report; here it only has to be there. */
vi.mock('@/imago/ui/frame/timezone-sync/timezone-sync', () => ({ TimezoneSync: () => <p data-timezone-sync="" /> }));
vi.mock('@/imago/retained-adapters/retained-provider', () => ({ RetainedSurface: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/imago/retained/components/auth/OrgReauthenticationPrompt', () => ({ OrgReauthenticationPrompt: () => null }));
vi.mock('@/imago/retained/components/orgs/OrgSurfaceBanner', () => ({ OrgSurfaceBanner: () => null }));
vi.mock('@/imago/retained-adapters/running-call', () => ({ CallBarElsewhere: () => <p data-call-bar-elsewhere="" /> }));

// Links here carry Imago's own paths (vitest.imago.config.ts), so the way back from an address reads them too.
vi.mock('@pagespace/lib/imago/imago-routes', async () => {
  const actual = await vi.importActual<typeof import('@pagespace/lib/imago/imago-routes')>('@pagespace/lib/imago/imago-routes');
  return { ...actual, imagoPathAt: (pathname: string) => actual.imagoPathAt(pathname) ?? pathname };
});

vi.mock('@/imago/routing/navigation', () => ({
  usePathname: () => navigation.pathname,
  useSearchParams: () => new URLSearchParams(navigation.search),
  // The palette navigates through the router; its own suite proves where.
  useRouter: () => ({ push: (path: string) => navigation.pushed.push(path) }),
}));
// The avatar menu's theme and text-size switchers need the root layout's providers;
// their own suites prove them. Here they only have to be in the menu.
vi.mock('@/imago/ui/components/theme-switcher/theme-switcher', () => ({
  ThemeSwitcher: () => h('div', { role: 'radiogroup', 'aria-label': 'Theme' }),
}));
vi.mock('@/imago/ui/components/text-size-switcher/text-size-switcher', () => ({
  TextSizeSwitcher: () => h('div', { role: 'group', 'aria-label': 'Text size' }),
}));

// The drive switcher is apps/web's dialog on the retained stores; its own suite
// (and the brand chip's) proves it. Here it only has to open from the tile.
vi.mock('@/imago/retained/components/layout/navbar/DriveSwitcherDialog', () => ({
  default: ({ open }: { open: boolean }) => (open ? h('div', { role: 'dialog', 'aria-label': 'Switch drive' }) : null),
}));

// The messages pane loads through SWR and realtime; its own suite proves it
// against the real hooks. Here it only shows what the shell handed it.
vi.mock('@/imago/ui/messages/messages-pane/messages-pane', async () => {
  const { default: Link } = await import('@/imago/routing/link');
  return {
  MessagesPane: ({
    driveId,
    selectedPageId,
    selectedConversationId,
  }: {
    driveId: string | null;
    selectedPageId: string | null;
    selectedConversationId: string | null;
  }) =>
    h('div', {
      'data-messages-pane': driveId ?? '',
      'data-page': selectedPageId ?? '',
      'data-conversation': selectedConversationId ?? '',
    }, ['channel-1', 'channel-2'].map((id) => h(Link, { key: id, href: `/${driveId}/messages/${id}`, 'aria-label': id }))),
  };
});


// The tasks pane loads through SWR; its own suite proves it against the real
// client. Here it only shows what the shell handed it.
vi.mock('@/imago/ui/tasks/tasks-pane/tasks-pane', () => ({
  TasksPane: ({ driveId, selectedPageId }: { driveId: string; selectedPageId: string | null }) =>
    h('div', { 'data-tasks-pane': driveId, 'data-selected': selectedPageId ?? '' }),
  NewTaskListAction: () => h('button', { type: 'button', 'aria-label': 'New task list' }),
}));

// The files pane loads its tree through SWR and realtime; its own suite
// proves it against the real hooks. Here it draws the real list pane (so
// Close sidebar, and a phone head's Open sidebar and Ask, behave as in the app)
// around what the shell handed it.
vi.mock('@/imago/ui/files/files-pane/files-pane', async () => {
  const { ListPane } = await import('@/imago/ui/frame/list-pane/list-pane');
  return {
    FilesPane: ({
      driveId,
      selectedPageId,
      variant,
      title,
      leading,
      trailing,
    }: {
      driveId: string;
      selectedPageId: string | null;
      variant: 'list' | 'tree' | 'drawer';
      title: string;
      leading?: ReactNode;
      trailing?: ReactNode;
    }) =>
      h(
        ListPane,
        { section: 'files', variant, title, leading, trailing, actions: h('button', { type: 'button', 'aria-label': 'New page' }) },
        h('div', { 'data-files-pane': driveId, 'data-selected': selectedPageId ?? '', 'data-variant': variant },
          selectedPageId === null ? null : h('a', { href: `/${driveId}/files/${selectedPageId}`, 'data-files-row': '', onClick: (event: { preventDefault: () => void }) => event.preventDefault() }, 'open page')),
      ),
  };
});

// The chat pane loads agents, conversations and turns through SWR; its own
// suite proves it against the real hooks. Here it shows what the shell handed
// it (the head's leading and trailing controls), the context the stage gives
// it, and how often it mounted.
const chatMounts = vi.hoisted(() => ({ count: 0, turn: null as { readonly wait: () => Promise<void> } | null }));
vi.mock('@/imago/ui/chat/chat-pane/chat-pane', async () => {
  const { useState } = await import('react');
  const { chatContextFor } = await import('../stage/stage');
  const { renderPaneHeader } = await import('../pane/pane-header');
  const { useChatTurn } = await import('../../chat/chat-after-page');
  return {
    ChatPane: ({
      stage,
      driveName,
      homeDriveId,
      leading,
      trailing,
    }: {
      stage: Stage;
      driveName?: string;
      homeDriveId: string | null;
      leading?: ReactNode;
      trailing?: ReactNode;
    }) => {
      useState(() => {
        chatMounts.count += 1;
        return chatMounts.count;
      });
      chatMounts.turn = useChatTurn();
      const context = chatContextFor(stage, driveName === undefined ? {} : { drive: driveName });
      return h(
        'aside',
        { 'aria-label': 'Imago', 'data-density': context.density, 'data-drive': stage.driveId ?? '', 'data-home': homeDriveId ?? '' },
        renderPaneHeader({ title: 'Imago', leading, actions: trailing }),
        context.contextLabel,
      );
    },
  };
});

// The page head loads the page, its trail and classic's share and presence; its own suite
// proves them. Here it only has to carry the shell's Show sidebar, Ask and Close page.
vi.mock('@/imago/ui/files/page-head/page-head', async () => {
  const { renderPaneHeader } = await import('../pane/pane-header');
  return {
    PageHead: ({ pageId, leading, trailing }: { pageId: string; leading?: ReactNode; trailing?: ReactNode }) =>
      renderPaneHeader({ title: `page ${pageId}`, leading, actions: trailing }),
  };
});

// The phone page head and Back load the page, its trail and the drive's tabs; their own suite proves them.
// Here the head only has to carry the shell's Open sidebar and Ask.
vi.mock('@/imago/ui/frame/phone/phone-doc-head', () => ({
  PhoneDocHead: ({ pageId, leading, ask }: { pageId: string; leading?: ReactNode; ask?: ReactNode }) => h('header', { 'data-phone-head': pageId }, leading, ask),
}));
// Ask on a page reads the page's type; its own suite proves the composer rule. Here every page is a document.
vi.mock('@/imago/ui/frame/phone/phone-ask', async () => {
  const actual = await vi.importActual<typeof import('../phone/phone-ask')>('../phone/phone-ask');
  return { ...actual, PhonePageAsk: ({ onPress }: { onPress: () => void }) => h(actual.PhoneAsk, { onPress }) };
});
vi.mock('@/imago/ui/frame/phone/phone-chat-back', () => ({
  PhoneChatBack: ({ onBack }: { onBack: () => void }) => h('button', { type: 'button', 'aria-label': 'Back to Q4 Launch Plan', onClick: onBack }),
}));

// The chat history loads through SWR; its own suite proves it beside the real
// chat pane. Here it only has to be in the list slot, with its Close sidebar
// wired to the store as the real one is.
const historyMounts = vi.hoisted(() => ({ count: 0 }));
vi.mock('@/imago/ui/chat/chat-history/chat-history', async () => {
  const { useState } = await import('react');
  const { dispatch, transactions } = await import('../../store/transactions');
  return {
    ChatHistory: ({ drawer = false, onPick, leading, trailing }: { drawer?: boolean; onPick?: () => void; leading?: ReactNode; trailing?: ReactNode }) => {
      useState(() => {
        historyMounts.count += 1;
        return historyMounts.count;
      });
      return drawer
        ? h('section', { 'aria-label': 'Chat history', 'data-variant': 'drawer' }, h('button', { type: 'button', 'aria-label': 'Open Q3 launch', onClick: onPick }))
        : h(
            'section',
            { 'aria-label': 'Chat history' },
            leading,
            trailing,
            onPick === undefined ? null : h('button', { type: 'button', 'aria-label': 'Open Q3 launch', onClick: onPick }),
            h('button', { type: 'button', 'aria-label': 'Close sidebar', onClick: () => dispatch(transactions.collapseSection, 'chat') }),
          );
    },
  };
});

// A drive tool's pane loads its own data; its suites prove it. Here it only has to be in the list slot.
vi.mock('@/imago/ui/frame/tool-pane/tool-pane', async () => {
  const { default: Link } = await import('@/imago/routing/link');
  return {
  ToolPane: ({ tool, driveId, variant, leading, trailing }: { tool: string; driveId: string; variant?: string; leading?: ReactNode; trailing?: ReactNode }) =>
    h('div', { 'data-tool-pane': `${tool}:${driveId}`, 'data-variant': variant }, leading, trailing,
      tool === 'agents' ? ['s1', 's2'].map((id) => h(Link, { key: id, href: `/${driveId}/agents?workspace=${id}`, 'aria-label': id })) : null,
      tool === 'workflows' ? ['w1', 'w2'].map((id) => h(Link, { key: id, href: `/${driveId}/workflows/view?id=${id}`, 'aria-label': id })) : null),
  };
});

const { Shell } = await import('./shell');

let root: Root | null = null;
let container: HTMLElement;
const realtime = fakeRealtime();

const initialDrives = [
  { id: 'home-1', name: 'Home', kind: 'HOME' as const },
  { id: 'drive-1', name: 'Alpha', kind: 'STANDARD' as const },
];

/** A window of the given width: matchMedia answers the tier queries from it. */
const setWidth = (width: number) => {
  window.matchMedia = ((query: string) => {
    const max = Number(/max-width: ([\d.]+)px/.exec(query)?.[1]);
    return {
      matches: width <= max,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as MediaQueryList;
  }) as typeof window.matchMedia;
};

/** Next's Link follows a click only under a router: this one puts the link's address on the stage. */
const linkRouter = {
  push: async (href: string) => {
    const url = new URL(href, 'http://imago.test');
    navigation.search = url.search.slice(1);
    show(url.pathname);
    return true;
  },
  replace: async () => true,
  prefetch: async () => {},
} as unknown as NextRouter;

const render = (pathname: string) => act(() => show(pathname));

function show(pathname: string) {
  navigation.pathname = pathname;
  root?.render(
      h(RouterContext.Provider, { value: linkRouter }, h(RealtimeProvider, {
        client: realtime.client,
        children: h(Shell, { homeDriveId: 'home-1', initialDrives, children: h('p', { 'data-route': '' }, 'route') }),
      })),
  );
}

const slot = (name: string): HTMLElement => {
  const element = container.querySelector(`[data-slot="${name}"]`);
  if (!(element instanceof HTMLElement)) throw new Error(`no ${name} slot`);
  return element;
};

const byLabel = (label: string): HTMLElement | null => Array.from(container.querySelectorAll<HTMLElement>(`[aria-label="${label}"]`)).find((node) => !node.closest('[inert]')) ?? null;

const press = (label: string) => {
  const element = byLabel(label);
  if (element === null) throw new Error(`no ${label}`);
  act(() => element.click());
};

beforeEach(() => {
  setUiState(createInitialState());
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  navigation.search = '';
  // @ts-expect-error the jsdom default has no matchMedia
  delete window.matchMedia;
});

describe('Shell at 1024 to 1279 (C-Resp-Tablet-Doc)', () => {
  beforeEach(() => setWidth(1100));

  test('the pane stays docked at 236px and Imago is a 340px sheet with a scrim', () => {
    render('/drive-1/files/page-1');
    assert({
      given: 'a page open at 1100px',
      should: 'dock the pane at 236px, make Imago a 340px right sheet and offer the scrim and Collapse Imago',
      actual: [
        container.firstElementChild?.getAttribute('data-tier'),
        container.firstElementChild?.getAttribute('data-imago'),
        slot('list').style.right.includes('236px'),
        slot('chat').dataset.placement === 'overlay',
        slot('chat').className.includes('absolute'),
        byLabel('Dismiss Imago overlay') !== null,
        byLabel('Collapse Imago') !== null,
      ],
      expected: ['overlay', 'overlay', true, true, true, true, true],
    });
  });

  test('the scrim and Collapse Imago close the sheet and the Ask pill reopens it', () => {
    render('/drive-1/files/page-1');
    press('Dismiss Imago overlay');
    const afterScrim = [getUiState().resources.imagoCollapsed, byLabel('Dismiss Imago overlay'), slot('chat').dataset.placement === 'hidden'];
    const ask = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Ask');
    if (ask === undefined) throw new Error('no Ask pill');
    act(() => ask.click());
    const reopened = [getUiState().resources.imagoCollapsed, byLabel('Dismiss Imago overlay') !== null];
    press('Collapse Imago');
    assert({
      given: 'the scrim pressed, then Ask, then Collapse Imago',
      should: 'collapse Imago to the Ask pill, reopen the sheet, and collapse it again',
      actual: [afterScrim, reopened, getUiState().resources.imagoCollapsed],
      expected: [[true, null, true], [false, true], true],
    });
  });

  test('with the page closed Imago is the full-width ground, and closing it leaves the empty middle', () => {
    render('/drive-1/files');
    const ground = [slot('chat').dataset.placement === 'inline', byLabel('Dismiss Imago overlay'), byLabel('Close Imago') !== null];
    press('Close Imago');
    assert({
      given: 'the Files index at 1100px, then Close Imago',
      should: 'fill the middle with Imago and no scrim, then show the empty middle',
      actual: [ground, container.firstElementChild?.getAttribute('data-imago')],
      expected: [[true, null, true], 'none'],
    });
  });

  test('with the pane closed Show sidebar moves into the first head', () => {
    render('/drive-1/files/page-1');
    press('Close sidebar');
    assert({
      given: 'the pane closed beside a page',
      should: 'close the pane slot and offer Show sidebar',
      actual: [slot('list').dataset.placement === 'hidden', byLabel('Show sidebar') !== null],
      expected: [true, true],
    });
  });
});

const imago = () => container.firstElementChild?.getAttribute('data-imago');
const askImago = () => {
  const ask = Array.from(container.querySelectorAll('button')).find((button) => /^Ask/.test(button.textContent ?? '') && !button.closest('[inert]'));
  if (ask === undefined) throw new Error('no Ask');
  act(() => ask.click());
};

describe.each([['narrow', 694], ['overlay', 1100]])('opening something where Imago floats (%s)', (_tier, width) => {
  test('one click on another channel opens it and folds Imago', () => {
    setWidth(width);
    render('/drive-1/messages');
    press('channel-1');
    const first = [navigation.pathname, imago()];
    askImago();
    const scrim = byLabel('Dismiss Imago overlay')?.style.left;
    const asked = [imago(), scrim !== undefined && scrim === slot('object').style.left && scrim !== '0px'];
    press('channel-2');
    assert({
      given: 'a channel clicked, Ask, then another channel clicked',
      should: 'open each uncovered, with the scrim over the page alone in between',
      actual: [first, asked, [navigation.pathname, imago()]],
      expected: [['/drive-1/messages/channel-1', 'collapsed'], ['overlay', true], ['/drive-1/messages/channel-2', 'collapsed']],
    });
  });

  test('a click on the channel already open uncovers it', () => {
    setWidth(width);
    window.history.replaceState(null, '', '/drive-1/messages/channel-1');
    render('/drive-1/messages/channel-1');
    if (imago() !== 'overlay') askImago();
    press('channel-1');
    window.history.replaceState(null, '', '/');
    assert({ given: 'Imago open over a channel and its row clicked', should: 'fold Imago', actual: imago(), expected: 'collapsed' });
  });

  test('another Console session folds it too', () => {
    setWidth(width);
    render('/drive-1/agents');
    press('s1');
    const first = imago();
    // The session's bar, which holds Ask, waits for a session this suite does not load.
    act(() => dispatch(transactions.expandImago, undefined));
    const asked = imago();
    press('s2');
    assert({
      given: 'a session clicked, Ask, then another session, which changes only the query',
      should: 'uncover each session',
      actual: [first, asked, imago(), navigation.search],
      expected: ['collapsed', 'overlay', 'collapsed', 'workspace=s2'],
    });
  });

  test('a list row that changes only the query uncovers it; a query changed elsewhere does not', () => {
    setWidth(width);
    const at = (address: string) => {
      window.history.replaceState(null, '', address);
      navigation.search = address.split('?')[1] ?? '';
      render('/drive-1/workflows/view');
    };
    at('/drive-1/workflows/view?id=w1');
    if (imago() !== 'overlay') askImago();
    at('/drive-1/workflows/view?id=w1&tab=runs');
    const redirected = imago();
    press('w2');
    window.history.replaceState(null, '', '/');
    assert({
      given: 'Imago open over a workflow, its query replaced, then another workflow clicked in the list',
      should: 'stay open through the replace and fold on the click',
      actual: [redirected, imago(), navigation.search],
      expected: ['overlay', 'collapsed', 'id=w2'],
    });
  });

  test('a pick made while Imago is docked leaves no fold for later', () => {
    setWidth(1440);
    render('/drive-1/messages/channel-1');
    act(() => dispatch(transactions.foldImago, undefined));
    assert({ given: 'a list pick in a wide window', should: 'keep Imago docked and forget the fold', actual: [imago(), getUiState().resources.imagoFolded], expected: ['docked', false] });
  });

  test('widening docks Imago again, unless the viewer collapsed it', () => {
    const widened = (dismiss: boolean) => {
      setWidth(width);
      render('/drive-1/messages');
      press('channel-1');
      askImago();
      if (dismiss) press('Collapse Imago');
      else press('channel-2');
      setWidth(1440);
      render(navigation.pathname ?? '');
      return imago();
    };
    assert({
      given: 'Imago folded by opening a channel, then by Collapse Imago, and the window widened',
      should: 'dock it after the first and leave it collapsed after the second',
      actual: [widened(false), widened(true)],
      expected: ['docked', 'collapsed'],
    });
  });
});

test('narrowing a window with a page open folds Imago, and widening brings it back', () => {
  const at = (width: number) => {
    setWidth(width);
    render('/drive-1/files/page-1');
    return [slot('list').dataset.placement, imago()];
  };
  assert({
    given: 'a page beside the sidebar and docked Imago, taken to 1100px, 694px and back to 1440px',
    should: 'float Imago at 1100px, fold it at 694px and dock it again',
    actual: [at(1440), at(1100), at(694), at(1440)],
    expected: [['inline', 'docked'], ['inline', 'overlay'], ['inline', 'collapsed'], ['inline', 'docked']],
  });
});

describe.each([['600 to 1023', 694], ['1024 to 1279', 1100], ['1280 and up', 1440]])('the rail at %s', (_name, width) => {
  beforeEach(() => setWidth(width));

  const rail = (label: string): HTMLAnchorElement => {
    const link = slot('rail').querySelector<HTMLAnchorElement>(`a[aria-label="${label}"]`);
    if (link === null) throw new Error(`no ${label} on the rail`);
    return link;
  };
  const columns = () => [slot('list').dataset.placement, container.firstElementChild?.getAttribute('data-imago')];

  test.runIf(width < 1024)('the pane is a column that pushes the middle, and a loaded page is not covered', () => {
    render('/drive-1/files');
    const ground = [columns(), slot('chat').style.left === slot('list').style.right.replace('calc(100% - ', '').slice(0, -1)];
    act(() => root?.unmount());
    root = createRoot(container);
    render('/drive-1/files/page-1');
    assert({
      given: 'the Files index, then a page loaded, at 694px',
      should: 'start Imago, then the page, where the pane ends, with no scrim and Imago folded beside the page',
      actual: [ground, columns(), slot('object').style.left !== '0px', byLabel('Dismiss sidebar')],
      expected: [[['inline', 'ground'], true], ['inline', 'collapsed'], true, null],
    });
  });

  test.runIf(width < 1280)('a rail item opens its section with its list showing, even one hidden before', () => {
    render('/drive-1/tasks');
    press('Close sidebar');
    const closed = columns();
    render('/drive-1/files/page-1');
    askImago();
    act(() => rail('Tasks').click());
    const tasks = [columns(), container.querySelector('[data-slot="list"] [data-tasks-pane]') !== null];
    act(() => rail('Messages').click());
    const messages = columns();
    press('channel-1');
    assert({
      given: 'Tasks hidden, Imago open over a page, Tasks then Messages pressed on the rail, then a channel picked',
      should: 'show each list beside Imago, then keep it beside the uncovered channel',
      actual: [closed, tasks, messages, columns()],
      expected: [['hidden', 'ground'], [['inline', 'ground'], true], ['inline', 'ground'], ['inline', 'collapsed']],
    });
  });

  test('the section you are in shows and hides its list, and its open page stays open', () => {
    render('/drive-1/files/page-1');
    act(() => dispatch(transactions.foldImago, undefined));
    const after = [0, 1].map(() => {
      act(() => rail('Pages').click());
      return [navigation.pathname, slot('list').dataset.placement, slot('object').dataset.placement];
    });
    assert({
      given: 'Pages pressed twice with a page open',
      should: 'hide the list, then show it, with the page there throughout',
      actual: after,
      expected: [['/drive-1/files/page-1', 'hidden', 'inline'], ['/drive-1/files/page-1', 'inline', 'inline']],
    });
  });

  test.runIf(width < 1024)('the active rail item toggles its list, and uncovers it from under Imago first', () => {
    render('/drive-1/files/page-1');
    askImago();
    const under = columns();
    const after = [0, 1, 2].map(() => {
      act(() => rail('Pages').click());
      return columns();
    });
    assert({
      given: 'Pages pressed three times, starting with Imago open over a page and its list',
      should: 'fold Imago, hide the list, then show it again',
      actual: [under, after],
      expected: [['inline', 'overlay'], [['inline', 'collapsed'], ['hidden', 'collapsed'], ['inline', 'collapsed']]],
    });
  });

  test('every other destination arrives with its list', () => {
    render('/drive-1');
    const destinations: readonly [string, string][] = [['Calendar', 'calendar'], ['Console', 'agents'], ['Drive settings', 'settings']];
    const shown = destinations.map(([label, section]) => {
      act(() => dispatch(transactions.collapseSection, section as 'calendar'));
      act(() => rail(label).click());
      return [navigation.pathname, slot('list').dataset.placement, rail(label).getAttribute('aria-expanded')];
    });
    act(() => dispatch(transactions.collapseSection, 'members'));
    const members = slot('rail').querySelector<HTMLAnchorElement>('[aria-label="More tools"] a[href="/drive-1/members"]');
    act(() => members?.click());
    assert({
      given: 'Calendar, Console, Drive settings and Members under More, each with its list hidden before',
      should: 'open each with its list showing',
      actual: [...shown, [navigation.pathname, slot('list').dataset.placement]],
      expected: [
        ['/drive-1/calendar/view', 'inline', 'true'],
        ['/drive-1/agents', 'inline', 'true'],
        ['/drive-1/settings', 'inline', 'true'],
        ['/drive-1/members', 'inline'],
      ],
    });
  });

  test('the calendar’s tile reopens a closed calendar', () => {
    render('/drive-1/calendar');
    const closed = rail('Calendar').getAttribute('aria-expanded');
    act(() => rail('Calendar').click());
    const reopened = [navigation.pathname, slot('list').dataset.placement];
    act(() => rail('Calendar').click());
    assert({
      given: 'the calendar’s list with its screen closed, and its tile clicked twice',
      should: 'open the screen with the list still there, then hide the list',
      actual: [closed, reopened, slot('list').dataset.placement, rail('Calendar').getAttribute('aria-expanded')],
      expected: [null, ['/drive-1/calendar/view', 'inline'], 'hidden', 'false'],
    });
  });

  test('a modified click on the current tile stays the link’s', () => {
    render('/drive-1/files/page-1');
    let left = false;
    const seen = (event: Event) => { left = !event.defaultPrevented; event.preventDefault(); };
    window.addEventListener('click', seen);
    act(() => { rail('Pages').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })); });
    window.removeEventListener('click', seen);
    assert({
      given: 'Pages ⌘-clicked while its list is showing',
      should: 'leave the click to the browser and the list as it is',
      actual: [left, slot('list').dataset.placement],
      expected: [true, 'inline'],
    });
  });
});

test('one chat host survives the phone breakpoint in both directions', () => {
  setWidth(1440);
  render('/drive-1');
  const desktopChat = byLabel('Imago');
  if (desktopChat === null) throw new Error('no Imago on desktop');
  setWidth(390);
  render('/drive-1');
  assert({
    given: 'the same route crossing from desktop to phone',
    should: 'show the same chat host',
    actual: byLabel('Imago') === desktopChat,
    expected: true,
  });
  setWidth(1440);
  render('/drive-1');
  assert({
    given: 'the same route crossing back to desktop',
    should: 'show the same chat host',
    actual: byLabel('Imago') === desktopChat,
    expected: true,
  });
});

describe('Shell on a phone (C-Resp-Phone-Tree)', () => {
  beforeEach(() => {
    setWidth(390);
    navigation.pushed = [];
  });

  test('a phone from its first render still reports its timezone', () => {
    render('/drive-1/files');
    assert({
      given: 'a window that was never any wider than a phone',
      should: 'mount what tells the server the timezone, as every other tier does',
      actual: [container.firstElementChild?.getAttribute('data-tier'), container.querySelectorAll('[data-timezone-sync]').length],
      expected: ['phone', 1],
    });
  });

  const opener = () => Array.from(container.querySelectorAll<HTMLElement>('[data-phone-drawer-opener]')).find(node => !node.closest('[inert]')) ?? null;
  const askOf = () => Array.from(container.querySelectorAll('a, button')).find((control) => control.textContent === 'Ask' && !control.closest('[inert]'));
  const drawer = () => container.querySelector('[role="dialog"][aria-label="Sidebar"]');
  const openDrawer = () => {
    const button = opener();
    if (button === null) throw new Error('no Open sidebar');
    act(() => button.click());
  };

  test('one column: no spine, no tab bar and no bottom chrome', () => {
    render('/drive-1/files');
    assert({
      given: 'the Files section at 390px',
      should: 'show no rail, no bottom bar, no floating Ask and no "Sections" nav, only the screen and its head',
      actual: [
        container.querySelector('[data-slot="rail"]:not([inert])'),
        container.querySelector('[data-slot="phone-bar"]'),
        container.querySelectorAll('nav[aria-label="Sections"]:not([inert])').length,
        container.querySelector('[data-slot="chat"]:not([inert])'),
        container.querySelector('main')?.nextElementSibling?.tagName,
      ],
      expected: [null, null, 0, null, undefined],
    });
  });

  test('an invite that failed during sign-in is explained, though a phone has no other app banner', () => {
    navigation.search = 'inviteError=TOKEN_EXPIRED';
    render('/drive-1');
    navigation.search = '';
    render('/drive-1');
    const shown = container.querySelector('[data-banner="inviteFailed"]')?.textContent?.includes('expired');
    const dismiss = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Dismiss');
    act(() => dismiss?.click());
    assert({
      given: 'a reason that has since left the address, then Dismiss',
      should: 'say the invite expired until it is dismissed',
      actual: [shown, container.querySelector('[data-banner]')],
      expected: [true, null],
    });
  });

  test('the Files tree fills the screen under the phone head: Open sidebar, New page and Ask', () => {
    render('/drive-1/files');
    const head = container.querySelector('section[aria-label="Files"] header');
    assert({
      given: 'the Files section at 390px',
      should: 'lead the head with Open sidebar, keep New page, end on an Ask link to the drive chat, and leave the switcher, Search and the bell to the drawer',
      actual: [
        container.querySelector('[data-slot="list"]:not([inert]) [data-files-pane]')?.getAttribute('data-files-pane'),
        head?.firstElementChild?.querySelector('[data-phone-drawer-opener]') !== null,
        head?.querySelector('[aria-label="New page"]') !== null,
        askOf()?.getAttribute('href'),
        byLabel('Switch drive: Alpha'),
        byLabel('Search'),
        Array.from(container.querySelectorAll('[aria-label^="Notifications"]')).some(node => !node.closest('[inert]')),
      ],
      expected: ['drive-1', true, true, '/drive-1', null, null, false],
    });
  });

  test('a tapped row opens its page full-screen', () => {
    render('/drive-1/files/page-1');
    assert({
      given: 'a page address at 390px',
      should: 'show the page screen and no Files pane',
      actual: [container.querySelector('[data-slot="object"]:not([inert]) [data-route]') !== null, container.querySelector('[data-slot="list"]:not([inert]) [data-files-pane]'), byLabel('page page-1') === null],
      expected: [true, null, true],
    });
  });

  test('a page shows its phone head with Open sidebar and Ask, and no Imago', () => {
    render('/drive-1/files/page-1');
    const head = container.querySelector('[data-phone-head]');
    assert({
      given: 'a page at 390px',
      should: 'draw the phone page head led by Open sidebar and ended by Ask, a body clear of the home indicator, and no Imago',
      actual: [
        head?.getAttribute('data-phone-head'),
        head?.firstElementChild?.hasAttribute('data-phone-drawer-opener'),
        head?.lastElementChild?.textContent,
        container.querySelector('[data-phone-doc-body]')?.className.includes('phone-safe-bottom'),
        byLabel('Imago'),
      ],
      expected: ['page-1', true, 'Ask', true, null],
    });
  });

  test('Ask opens Imago full-screen with Back; Back returns to the page', () => {
    render('/drive-1/files/page-1');
    act(() => (askOf() as HTMLElement | undefined)?.click());
    assert({
      given: 'Ask pressed on a phone page',
      should: 'show Imago with Open sidebar and Back to the page, and hide the page and Ask',
      actual: [
        byLabel('Imago') !== null,
        opener() !== null,
        byLabel('Back to Q4 Launch Plan') !== null,
        container.querySelector('[data-slot="object"]:not([inert]) [data-route]'),
        askOf(),
      ],
      expected: [true, true, true, null, undefined],
    });
    press('Back to Q4 Launch Plan');
    assert({
      given: 'Back pressed',
      should: 'return to the page with its Ask',
      actual: [byLabel('Imago'), container.querySelector('[data-slot="object"]:not([inert]) [data-route]') !== null, askOf()?.textContent],
      expected: [null, true, 'Ask'],
    });
  });

  const waits = async () => {
    let waiting = chatMounts.turn !== null;
    void chatMounts.turn?.wait().then(() => { waiting = false; });
    await act(async () => {});
    return waiting;
  };

  test('opened on a page, the chat behind it waits until it is opened', async () => {
    render('/drive-1/files/page-1');
    const behind = await waits();
    act(() => (askOf() as HTMLElement | undefined)?.click());
    assert({ given: 'a page at 390px, then Ask', should: 'hold the messages back, then let them load', actual: [behind, await waits()], expected: [true, false] });
  });

  test('opened on a page, the list behind it waits until it is opened; the sidebar has its own at once', () => {
    render('/drive-1/files/page-1');
    const behind = () => slot('list').querySelector('[data-files-pane]') !== null;
    const before = behind();
    act(() => { dispatch(transactions.openPhoneDrawer, undefined); });
    const drawer = container.querySelector('[data-variant="drawer"][data-files-pane="drive-1"]') !== null;
    act(() => { dispatch(transactions.closePhoneDrawer, undefined); });
    render('/drive-1/files');
    const opened = container.querySelector('[data-slot="list"]:not([inert]) [data-files-pane]') !== null;
    render('/drive-1/files/page-2');
    assert({
      given: 'a page at 390px, then its sidebar, then the Files tree, then another page',
      should: 'draw no list behind the first page, the sidebar\'s and the opened one at once, and keep it after that',
      actual: [before, drawer, opened, behind()],
      expected: [false, true, true, true],
    });
  });

  test('on a desktop, the list beside a page does not wait', () => {
    setWidth(1400);
    render('/drive-1/files/page-1');
    assert({ given: 'a page at 1400px', should: 'draw the list at once', actual: slot('list').querySelector('[data-files-pane]') !== null, expected: true });
  });

  test('opened on the chat, nothing waits', async () => {
    render('/drive-1');
    assert({ given: 'the chat at 390px', should: 'load its messages at once', actual: [byLabel('Imago') !== null, chatMounts.turn], expected: [true, null] });
  });

  test('on a desktop, nothing waits', async () => {
    setWidth(1400);
    render('/drive-1/files/page-1');
    assert({ given: 'a page with the chat beside it at 1400px', should: 'load its messages at once', actual: [byLabel('Imago') !== null, chatMounts.turn], expected: [true, null] });
  });

  test('leaving the page ends its full-screen Imago', () => {
    render('/drive-1/files/page-1');
    act(() => (askOf() as HTMLElement | undefined)?.click());
    render('/drive-1/files/page-2');
    assert({
      given: 'a navigation to another page while asking',
      should: 'show that page, not the chat',
      actual: [byLabel('Imago'), container.querySelector('[data-slot="object"]:not([inert]) [data-route]') !== null],
      expected: [null, true],
    });
  });

  test('every phone screen opens the drawer, and every screen but a chat asks Imago', () => {
    const screens = ['/drive-1', '/drive-1/files', '/drive-1/files/page-1', '/drive-1/messages', '/drive-1/tasks', '/drive-1/calendar', '/drive-1/agents', '/drive-1/trash', '/dm', '/notifications'];
    const seen = screens.map((path) => {
      render(path);
      return [path, opener() !== null, askOf() !== undefined];
    });
    assert({
      given: 'Home, Pages, a page, Messages, Tasks, Calendar, Console, Trash, DMs and the notifications',
      should: 'lead each head with Open sidebar, and end every one but the Home chat with Ask',
      actual: seen,
      expected: screens.map((path) => [path, true, path !== '/drive-1']),
    });
  });

  test('Open sidebar opens the drawer on the URL\u2019s section, and Search there opens the palette', () => {
    render('/drive-1/files');
    openDrawer();
    const opened = [drawer() !== null, drawer()?.querySelector('[aria-current]')?.getAttribute('aria-label'), container.querySelector('[data-variant="drawer"]')?.getAttribute('data-files-pane')];
    press('Search');
    assert({
      given: 'Open sidebar pressed on the Files tree, then Search in the drawer',
      should: 'open the drawer on Pages with the drive\u2019s tree, then close it for the palette',
      actual: [opened, getUiState().resources.paletteOpen, drawer()],
      expected: [[true, 'Pages', 'drive-1'], true, null],
    });
  });

  test('a section tapped in the drawer moves the middle, and the drawer lists that section next', () => {
    render('/drive-1/files/page-1');
    openDrawer();
    const row = drawer()?.querySelector<HTMLElement>('[aria-label="Messages"]');
    const href = row?.getAttribute('href') ?? '';
    act(() => row?.click());
    const closed = drawer();
    render(href);
    const middle = container.querySelector('[data-slot="list"]:not([inert]) [data-messages-pane]')?.getAttribute('data-messages-pane');
    openDrawer();
    assert({
      given: 'Messages tapped once in the drawer over a page, then the drawer opened again',
      should: 'close the drawer, show Messages on the screen, and mark and list Messages in the drawer',
      actual: [href, closed, middle, drawer()?.querySelector('nav [aria-current]')?.getAttribute('aria-label'), drawer()?.querySelector('[data-messages-pane]')?.getAttribute('data-messages-pane')],
      expected: ['/drive-1/messages', null, 'drive-1', 'Messages', 'drive-1'],
    });
  });

  test('Chat in the drawer opens the chat', () => {
    render('/drive-1/files/page-1');
    openDrawer();
    act(() => drawer()?.querySelector<HTMLElement>('nav [aria-label="Chat"]')?.click());
    assert({
      given: 'Chat tapped over a page',
      should: 'close the drawer on the chat itself, in one tap',
      actual: [navigation.pathname, navigation.search, drawer(), byLabel('Imago') !== null, byLabel('Chat history')],
      expected: ['/drive-1', '', null, true, null],
    });
  });

  test('Chat history in the drawer lands on the list of chats, and a chat picked there opens', () => {
    render('/drive-1/files/page-1');
    openDrawer();
    const row = drawer()?.querySelector<HTMLElement>('nav [aria-label="Chat history"]');
    act(() => row?.click());
    const listed = [navigation.pathname, navigation.search, byLabel('Chat history') !== null, byLabel('Imago'), opener() !== null, askOf()?.getAttribute('href')];
    press('Open Q3 launch');
    const picked = [...navigation.pushed];
    navigation.search = '';
    render('/drive-1');
    assert({
      given: 'Chat history tapped over a page, then a past chat',
      should: 'show the chats full screen with Open sidebar and Ask, then the chat itself',
      actual: [listed, picked, byLabel('Chat history'), byLabel('Imago') !== null],
      expected: [['/drive-1', 'list=chats', true, null, true, '/drive-1'], ['/drive-1'], null, true],
    });
  });

  test('a row tapped in the drawer closes full-screen Imago, the open page\u2019s own row included', () => {
    render('/drive-1/files/page-1');
    act(() => (askOf() as HTMLElement | undefined)?.click());
    const asking = byLabel('Imago') !== null;
    openDrawer();
    act(() => drawer()?.querySelector<HTMLElement>('[data-files-row]')?.click());
    assert({
      given: 'Imago full screen over a page, then that page\u2019s row tapped in the drawer',
      should: 'close the drawer and Imago, and show the page',
      actual: [asking, drawer(), byLabel('Imago'), container.querySelector('[data-slot="object"]:not([inert]) [data-route]') !== null],
      expected: [true, null, null, true],
    });
  });

  test('focus lands on the new screen\u2019s Open sidebar', () => {
    render('/drive-1/files/page-1');
    openDrawer();
    const row = drawer()?.querySelector<HTMLElement>('nav [aria-label="Messages"]');
    act(() => { row?.focus(); row?.click(); });
    const focused = document.activeElement;
    assert({
      given: 'Messages tapped in the drawer over a page',
      should: 'close the drawer and focus Open sidebar in the Messages head, out of anything inert',
      actual: [drawer(), focused?.getAttribute('aria-label'), focused?.closest('section')?.getAttribute('aria-label'), focused?.closest('[inert]')],
      expected: [null, 'Open sidebar', 'Messages', null],
    });
  });

  test('a chat picked from the drawer where no section is shows the chat', () => {
    render('/drive-1/settings');
    openDrawer();
    press('Open Q3 launch');
    assert({
      given: 'a past chat picked from the drawer\u2019s recent chats over Drive settings',
      should: 'close the drawer and go to the drive\u2019s chat',
      actual: [drawer(), navigation.pushed],
      expected: [null, ['/drive-1']],
    });
  });

  test('the account menu sits in the drawer\u2019s footer', () => {
    render('/drive-1/files');
    openDrawer();
    const account = drawer()?.querySelector('summary[aria-label="Account menu"]');
    assert({
      given: 'the drawer open',
      should: 'carry the account menu trigger inside the Sidebar dialog',
      actual: [account?.closest('details')?.querySelector('ul')?.getAttribute('aria-label'), account?.closest('[role="dialog"]')?.getAttribute('aria-label')],
      expected: ['Account', 'Sidebar'],
    });
  });

  test('the chat section is Imago with Open sidebar and no Ask', () => {
    render('/drive-1');
    assert({
      given: 'the chat section at 390px',
      should: 'show Imago as the screen, led by Open sidebar, with no bottom bar',
      actual: [byLabel('Imago') !== null, byLabel('Imago')?.querySelector('[data-phone-drawer-opener]') !== null, container.querySelector('[data-slot="phone-bar"]')],
      expected: [true, true, null],
    });
  });
});

describe('Shell resize seams (classic resizable panels)', () => {
  const seams = () => Array.from(container.querySelectorAll('[role="separator"]')).map((seam) => seam.getAttribute('aria-label'));

  test('desktop: the docked pane and docked Imago each carry a seam', () => {
    setWidth(1440);
    render('/drive-1/files/page-1');
    assert({
      given: 'a page open at 1440px',
      should: 'offer a seam on the tree and one on Imago',
      actual: seams(),
      expected: ['Resize sidebar', 'Resize Imago'],
    });
  });

  test('Imago on the ground has no seam of its own', () => {
    setWidth(1440);
    render('/drive-1/files');
    assert({
      given: 'the Files index at 1440px',
      should: 'offer only the sidebar seam',
      actual: seams(),
      expected: ['Resize sidebar'],
    });
  });

  test('1024 to 1279: the docked pane resizes, the Imago sheet does not', () => {
    setWidth(1100);
    render('/drive-1/files/page-1');
    assert({ given: 'a page open at 1100px', should: 'offer only the sidebar seam', actual: seams(), expected: ['Resize sidebar'] });
  });

  test('600 to 1023: the docked pane resizes; the phone never does', () => {
    setWidth(800);
    render('/drive-1/files/page-1');
    const narrow = seams();
    act(() => root?.unmount());
    root = createRoot(container);
    setWidth(390);
    render('/drive-1/files/page-1');
    assert({ given: 'the narrow tier, then a phone', should: 'offer only the sidebar seam, then none', actual: [narrow, seams()], expected: [['Resize sidebar'], []] });
  });

  test('a collapsed pane loses its seam', () => {
    setWidth(1440);
    render('/drive-1/files/page-1');
    press('Close sidebar');
    assert({ given: 'Close sidebar on the tree', should: 'leave only the Imago seam', actual: seams(), expected: ['Resize Imago'] });
  });

  test('a keyed resize sets the pane width and persists it', () => {
    setWidth(1440);
    localStorage.removeItem('imago:pane-sizes');
    render('/drive-1/files/page-1');
    const seam = container.querySelector('[aria-label="Resize Imago"]');
    if (!(seam instanceof HTMLElement)) throw new Error('no seam');
    act(() => {
      seam.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    const after = [slot('chat').style.left, localStorage.getItem('imago:pane-sizes')];
    const reset = container.querySelector('[aria-label="Resize Imago"]');
    if (!(reset instanceof HTMLElement)) throw new Error('no seam');
    act(() => {
      reset.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    assert({
      given: 'Home on the Imago seam, then a double-click',
      should: 'pin Imago to its minimum and store it, then put the token width back',
      actual: [after, slot('chat').style.left],
      expected: [['calc(100% - var(--workspace-drag-imago, 300px))', '{"left":null,"imago":300}'], 'calc(100% - var(--workspace-drag-imago, 360px))'],
    });
  });

  test('saved widths that no longer fit give way to the middle, and the saved pair is kept', () => {
    setWidth(1440);
    localStorage.setItem('imago:pane-sizes', '{"left":480,"imago":720}');
    // The columns row reports 1000px: 480 + 720 would leave the page nothing.
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() {
        this.callback([{ contentRect: { width: 1000 } } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      render('/drive-1/files/page-1');
      assert({
        given: 'a 480px pane and 720px Imago saved, in a 1000px row',
        should: 'draw both at their minimums so the page keeps 400px, without rewriting what was saved',
        actual: [slot('list').style.right, slot('chat').style.left, localStorage.getItem('imago:pane-sizes')],
        expected: ['calc(100% - var(--workspace-drag-left, 300px))', 'calc(100% - var(--workspace-drag-imago, 300px))', '{"left":480,"imago":720}'],
      });
    } finally {
      globalThis.ResizeObserver = original;
      localStorage.removeItem('imago:pane-sizes');
    }
  });
});

describe('Shell with the on-screen keyboard up', () => {
  /** iOS Safari's model: the layout viewport never shrinks for the keyboard, only the visual one. */
  const viewport = { height: 844, offsetTop: 0, listeners: [] as (() => void)[] };
  const fire = () => act(() => viewport.listeners.forEach((listener) => listener()));
  const frame = () => container.querySelector<HTMLElement>('[data-tier]');

  beforeEach(() => {
    setWidth(390);
    viewport.height = 844;
    viewport.offsetTop = 0;
    viewport.listeners = [];
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        get height() {
          return viewport.height;
        },
        get offsetTop() {
          return viewport.offsetTop;
        },
        scale: 1,
        addEventListener: (_type: string, listener: () => void) => viewport.listeners.push(listener),
        removeEventListener: (_type: string, listener: () => void) => {
          viewport.listeners = viewport.listeners.filter((entry) => entry !== listener);
        },
      },
    });
    Object.defineProperty(document.documentElement, 'clientHeight', { value: 844, configurable: true });
  });

  afterEach(() => {
    // @ts-expect-error jsdom has no visualViewport of its own
    delete window.visualViewport;
  });

  test('the frame, and the composer at its foot, follow the visual viewport as the keyboard opens and closes', () => {
    render('/drive-1');
    const closed = [frame()?.style.height, frame()?.style.top, frame()?.hasAttribute('data-keyboard')];
    viewport.height = 500;
    fire();
    const open = [frame()?.style.height, frame()?.style.top, frame()?.hasAttribute('data-keyboard')];
    viewport.offsetTop = 40;
    fire();
    const panned = [frame()?.style.height, frame()?.style.top];
    viewport.height = 844;
    viewport.offsetTop = 0;
    fire();
    assert({
      given: 'the phone chat at 390x844, iOS Safari’s keyboard opening to leave 500px, Safari panning 40px, then the keyboard closing',
      should: 'fill the dynamic viewport, shrink to the 500px above the keyboard, follow the pan, then fill the screen again',
      actual: [closed, open, panned, [frame()?.style.height, frame()?.style.top, frame()?.hasAttribute('data-keyboard')]],
      expected: [['', '', false], ['500px', '0px', true], ['500px', '40px'], ['', '', false]],
    });
  });

  test('the tablet tiers follow the keyboard too: iPad, landscape iPhone, Split View above 600px', () => {
    const heights = [700, 1024, 1366].map((width) => {
      setWidth(width);
      viewport.height = 844;
      render('/drive-1');
      viewport.height = 500;
      fire();
      const shown = [frame()?.dataset.tier, frame()?.style.height, frame()?.hasAttribute('data-keyboard')];
      viewport.height = 844;
      fire();
      return shown;
    });
    assert({
      given: 'the shell at 700px (narrow), 1024px (overlay) and 1366px (desktop) with the keyboard leaving 500px',
      should: 'end the frame at the keyboard on every tier, as the phone does',
      actual: heights,
      expected: [['narrow', '500px', true], ['overlay', '500px', true], ['desktop', '500px', true]],
    });
  });

  test('overlays outside the frame (dialogs, sheets, pickers) read the keyboard from the root', () => {
    render('/drive-1');
    const root = document.documentElement;
    const read = () => [
      root.hasAttribute('data-keyboard'),
      root.style.getPropertyValue('--visual-viewport-top'),
      root.style.getPropertyValue('--visual-viewport-height'),
      root.style.getPropertyValue('--keyboard-inset'),
    ];
    const closed = read();
    viewport.height = 500;
    viewport.offsetTop = 40;
    fire();
    const open = read();
    viewport.height = 844;
    viewport.offsetTop = 0;
    fire();
    assert({
      given: 'the keyboard opening to leave 500px panned 40px down, then closing',
      should: 'mark the root and publish the visible box and the keyboard inset, then clear them all',
      actual: [closed, open, read()],
      expected: [[false, '', '', ''], [true, '40px', '500px', '304px'], [false, '', '', '']],
    });
  });
});

describe('a running voice call on another screen', () => {
  test.each([1440, 1100, 390])('at %ipx', (width) => {
    setWidth(width);
    render('/drive-1/files/page-1');
    const bar = slot('stage').querySelector('[data-call-bar-elsewhere]');
    assert({
      given: 'any width of the frame',
      should: 'give the way back to the call one place, above the columns',
      actual: [bar !== null, bar?.closest('[data-slot="object"], [data-slot="chat"], [data-slot="list"]')],
      expected: [true, null],
    });
  });
});

describe('a tap shows at once, before the route arrives', () => {
  /** A router as Next's behaves: the address moves when the route's payload does, in a transition. */
  let arrive: () => void = () => {};
  let go: (href: string) => void = () => {};
  function Slow({ from }: { readonly from: string }) {
    const [route, setRoute] = useState<string | Promise<string>>(from);
    navigation.pathname = typeof route === 'string' ? route : use(route);
    go = (href) => {
      const landing = new Promise<string>((resolve) => { arrive = () => resolve(new URL(href, 'http://imago.test').pathname); });
      startTransition(() => setRoute(landing));
    };
    return h(Shell, { homeDriveId: 'home-1', initialDrives, children: h('div', { 'data-route': '' }, `route ${navigation.pathname}`, h('input')) });
  }
  const slowRouter = { ...linkRouter, push: async (href: string) => { go(href); return true; } } as unknown as NextRouter;
  const start = (from: string) => act(async () => {
    root?.render(h(RouterContext.Provider, { value: slowRouter }, h(RealtimeProvider, { client: realtime.client, children: h(Slow, { from }) })));
  });
  const tap = (element: HTMLElement | null) => act(async () => { element?.click(); });

  test('on a phone', async () => {
    setWidth(390);
    await start('/drive-1/files/page-1');
    await tap(container.querySelector<HTMLElement>('[data-phone-drawer-opener]'));
    await tap(container.querySelector<HTMLElement>('[role="dialog"] nav [aria-label="Messages"]'));
    const waiting = [navigation.pathname, getUiState().resources.phoneDrawerOpen, container.querySelector('[data-slot="list"]:not([inert]) [data-messages-pane]') !== null];
    await act(async () => arrive());
    assert({
      given: 'Messages tapped while its route has not arrived',
      should: 'close the drawer and show the Messages list already, and keep it once the route lands',
      actual: [waiting, navigation.pathname, container.querySelector('[data-slot="list"]:not([inert]) [data-messages-pane]') !== null],
      expected: [['/drive-1/files/page-1', false, true], '/drive-1/messages', true],
    });
  });

  test('a section that opens a screen waits on that screen, not on the old page', async () => {
    setWidth(390);
    await start('/drive-1/files/page-1');
    await tap(container.querySelector<HTMLElement>('[data-phone-drawer-opener]'));
    await tap(container.querySelector<HTMLElement>('[role="dialog"] nav [aria-label="Calendar"]'));
    const object = slot('object');
    const waiting = [object.querySelector('section')?.getAttribute('aria-label'), object.querySelector('[data-route]'), object.querySelector('[role="status"]')?.textContent];
    await act(async () => arrive());
    assert({
      given: 'Calendar tapped over a page, its route still on the way, then landed',
      should: 'show the Calendar screen loading without the page under it, then the route',
      actual: [waiting, slot('object').querySelector('[data-route]')?.textContent],
      expected: [['Calendar', null, 'Loading\u2026'], 'route /drive-1/calendar/view'],
    });
  });

  test.each([390, 800, 1440])('a row in a list, at %i', async (width) => {
    setWidth(width);
    await start(width === 390 ? '/drive-1/messages' : '/drive-1/messages/channel-1');
    await tap(slot('list').querySelector<HTMLElement>('[aria-label="channel-2"]'));
    const object = slot('object');
    const waiting = [navigation.pathname, object.closest('[inert]'), object.querySelector('[data-route]'), object.querySelector('[role="status"]')?.textContent];
    await act(async () => arrive());
    assert({
      given: 'a channel tapped in the Messages list, its route still on the way, then landed',
      should: 'show the channel\u2019s screen loading at once, then the route',
      actual: [waiting.slice(1), waiting[0] === '/drive-1/messages/channel-2', slot('object').querySelector('[data-route]')?.textContent],
      expected: [[null, null, 'Loading\u2026'], false, 'route /drive-1/messages/channel-2'],
    });
  });

  describe('a press that does not leave the page keeps what is written in it', () => {
    /** A page with typed text in it, and a row pressed at `width`; what the text is after the press. */
    const typedAfter = async (width: number, from: string, press: () => Promise<void>) => {
      setWidth(width);
      await start(from);
      const field = container.querySelector<HTMLInputElement>('[data-route] input');
      if (field === null) throw new Error('no field in the route');
      field.value = 'half a reply';
      await press();
      const pressed = container.querySelector<HTMLInputElement>('[data-route] input')?.value;
      await act(async () => arrive());
      return [pressed, container.querySelector<HTMLInputElement>('[data-route] input')?.value];
    };
    test.each([800, 1440])('the open page\u2019s own row, with a query in the address, at %i', async (width) => {
      navigation.search = 'tab=settings';
      const actual = await typedAfter(width, '/drive-1/messages/channel-1', () => tap(slot('list').querySelector<HTMLElement>('[aria-label="channel-1"]')));
      assert({ given: 'the open channel\u2019s row tapped while its address has a query', should: 'leave the page mounted through the tap and the landing', actual, expected: ['half a reply', 'half a reply'] });
    });

    test('a press its row swallowed', async () => {
      const actual = await typedAfter(1440, '/drive-1/messages/channel-1', async () => {
        const other = slot('list').querySelector<HTMLElement>('[aria-label="channel-2"]');
        const swallow = (event: Event) => { event.preventDefault(); event.stopPropagation(); };
        other?.parentElement?.addEventListener('click', swallow, { capture: true });
        await tap(other);
        other?.parentElement?.removeEventListener('click', swallow, { capture: true });
      });
      assert({ given: 'another channel\u2019s row swallowing the click that ends a long press', should: 'leave the page mounted', actual, expected: ['half a reply', 'half a reply'] });
    });
  });

  test('a link at the drawer\u2019s foot, and the drawer opened again meanwhile', async () => {
    setWidth(390);
    await start('/drive-1/files/page-1');
    const openIt = () => tap([...container.querySelectorAll<HTMLElement>('[data-phone-drawer-opener]')].find((button) => button.closest('[inert]') === null) ?? null);
    await openIt();
    await tap([...container.querySelectorAll<HTMLElement>('[role="dialog"] ul[aria-label="Drive settings"] a')].find((link) => link.textContent === 'Members') ?? null);
    const waiting = [navigation.pathname, getUiState().resources.phoneDrawerOpen, slot('list').getAttribute('data-placement'), container.querySelector('[data-route]')?.closest('[inert]') !== null];
    await openIt();
    await act(async () => arrive());
    assert({
      given: 'Members tapped over a page, the sidebar opened again, then the route landing',
      should: 'show Members\u2019 list over the old page at the tap, and keep the sidebar open as the route lands',
      actual: [waiting, navigation.pathname, getUiState().resources.phoneDrawerOpen],
      expected: [['/drive-1/files/page-1', false, 'screen', true], '/drive-1/members', true],
    });
  });

  test('on the rail', async () => {
    setWidth(1440);
    await start('/drive-1/files');
    await tap(slot('rail').querySelector<HTMLElement>('a[aria-label="Tasks"]'));
    assert({
      given: 'Tasks pressed on the rail while its route has not arrived',
      should: 'mark Tasks and show its list already',
      actual: [navigation.pathname, slot('rail').querySelector('a[aria-label="Tasks"]')?.getAttribute('aria-current'), container.querySelector('[data-slot="list"] [data-tasks-pane]') !== null],
      expected: ['/drive-1/files', 'page', true],
    });
    await act(async () => arrive());
  });
});
