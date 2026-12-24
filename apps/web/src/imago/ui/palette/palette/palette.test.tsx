// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { useRetainedChatSelection } from '@/imago/retained-adapters/session-selection';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import type { DriveSummary } from '../../frame/drives/drives';
import { stageFor } from '../../frame/stage/stage';
import { createInitialState } from '../../store/state';
import { getUiState, setUiState } from '../../store/store';
import { click, mount, press, typeInto, unmountAll } from '../../test-support/dom';
import { fakeWeb, type FakeRoute } from '../../test-support/fake-web';
import { useHotkeyStore } from '@/imago/retained/stores/useHotkeyStore';

/** What the palette asked the server for its search; Imago's id, read for its orb, is not part of it. */
const searches = (web: ReturnType<typeof fakeWeb>): string[] =>
  web.requests.map((request) => request.url).filter((url) => url !== '/api/user/builtin-agents' && url !== '/api/ai/page-agents/orb-colors');

const router = vi.hoisted(() => ({ pushed: [] as string[] }));
vi.mock('@/imago/routing/navigation', () => ({
  useRouter: () => ({ push: (href: string) => router.pushed.push(href) }),
}));

const { CommandPalette } = await import('./palette');

const drives: DriveSummary[] = [
  { id: 'home-1', name: 'Home', kind: 'HOME' },
  { id: 'd-1', name: 'Alpha', kind: 'STANDARD' },
  { id: 'd-2', name: 'Beta', kind: 'STANDARD' },
];

const page = (id: string, label: string, pageType: string, driveId: string) => ({
  id,
  label,
  type: 'page',
  data: { pageType, driveId },
  description: `${pageType.toLowerCase()} · ${id}`,
});

/** What apps/web's search answers for "road" in Alpha, and across every drive. */
const inAlpha = [
  page('p-1', 'Roadmap', 'DOCUMENT', 'd-1'),
  page('p-2', 'road-crew', 'CHANNEL', 'd-1'),
  page('p-3', 'Road tasks', 'TASK_LIST', 'd-1'),
];
const everywhere = [
  page('p-1', 'Roadmap', 'DOCUMENT', 'd-1'),
  page('a-1', 'Road planner', 'AI_CHAT', 'd-2'),
  { id: 'u-1', label: 'Road Runner', type: 'user', data: {}, description: 'User (cross-drive)' },
];

const ALPHA_ROAD = 'GET /api/mentions/search?q=road&types=page%2Cuser&driveId=d-1';
const HOME_ROAD = 'GET /api/mentions/search?q=road&types=page%2Cuser&driveId=home-1';
const ALL_ROAD = 'GET /api/mentions/search?q=road&types=page%2Cuser&crossDrive=true';
const ALPHA_RECENT = 'GET /api/mentions/search?types=page&driveId=d-1';

const answer =
  (body: unknown): FakeRoute =>
  () =>
    Response.json(body);

const setup = (pathname = '/d-1/files', routes: Record<string, FakeRoute> = {}, driveList: readonly DriveSummary[] | null = drives) => {
  const web = fakeWeb({ [ALPHA_ROAD]: answer(inAlpha), [HOME_ROAD]: answer([]), [ALL_ROAD]: answer(everywhere), ...routes });
  const container = mount(
    <ImagoSWRProvider client={web.client}>
      <textarea aria-label="Message Imago" />
      <CommandPalette stage={stageFor(pathname)} homeDriveId="home-1" drives={driveList} delayMs={1} />
    </ImagoSWRProvider>,
  );
  const composer = container.querySelector('textarea') as HTMLTextAreaElement;
  return { web, container, composer };
};

/** The "All workspaces" segment of the scope switch. */
const allWorkspaces = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((radio) => radio.textContent === 'All workspaces') as HTMLButtonElement;
const dialog = (container: HTMLElement) => container.querySelector('[role="dialog"]');
const field = (container: HTMLElement) => container.querySelector<HTMLInputElement>('input[role="combobox"]');
const options = (container: HTMLElement) =>
  [...container.querySelectorAll('[role="option"]')].map((option) => ({
    text: option.textContent,
    selected: option.getAttribute('aria-selected'),
  }));
const ctrlK = (target: Element) => {
  const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
  act(() => {
    target.dispatchEvent(event);
  });
  return event.defaultPrevented;
};
/**
 * Polls until `check` passes. Each poll waits inside act(), so what the fake
 * server answers in the meantime is rendered before the check reads the DOM.
 */
const settle = async (check: () => void): Promise<void> => {
  for (let waited = 0; ; waited += 5) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    try {
      check();
      return;
    } catch (error) {
      if (waited >= 1000) throw error;
    }
  }
};
const listed = (container: HTMLElement, count: number) =>
  settle(() => {
    if (options(container).length !== count) throw new Error(`not ${count} results`);
  });

beforeEach(() => {
  setUiState(createInitialState());
  router.pushed = [];
});

afterEach(() => {
  unmountAll();
});

describe('CommandPalette', () => {
  test('keyboard only: open, search, move and select', async () => {
    const { web, container, composer } = setup();
    composer.focus();
    const closedBefore = dialog(container) === null;
    const prevented = ctrlK(composer);
    const focusedField = document.activeElement === field(container);
    typeInto(field(container) as HTMLInputElement, 'road');
    await listed(container, 3);
    const first = options(container);
    press(field(container) as HTMLInputElement, 'ArrowDown');
    const second = options(container).map((option) => option.selected);
    press(field(container) as HTMLInputElement, 'Enter');

    assert({
      given: 'Ctrl-K in the composer, "road" typed, ↓ and Enter, with no pointer',
      should:
        'open over the frame with the field focused, list the drive’s matches with the first highlighted, move to the second, open that channel in Messages, close and give focus back to the composer',
      actual: {
        closedBefore,
        prevented,
        focusedField,
        asked: searches(web),
        first,
        second,
        pushed: router.pushed,
        closed: dialog(container) === null,
        focusBack: document.activeElement === composer,
      },
      expected: {
        closedBefore: true,
        prevented: true,
        focusedField: true,
        asked: ['/api/mentions/search?q=road&types=page%2Cuser&driveId=d-1'],
        first: [
          { text: 'Roadmap↵', selected: 'true' },
          { text: 'road-crew', selected: 'false' },
          { text: 'Road tasks', selected: 'false' },
        ],
        second: ['false', 'true', 'false'],
        pushed: ['/d-1/messages/p-2'],
        closed: true,
        focusBack: true,
      },
    });
  });

  test('wrapping and the task list', async () => {
    const { container } = setup();
    ctrlK(document.body);
    typeInto(field(container) as HTMLInputElement, 'road');
    await listed(container, 3);
    press(field(container) as HTMLInputElement, 'ArrowUp');
    const wrapped = options(container).map((option) => option.selected);
    press(field(container) as HTMLInputElement, 'Enter');

    assert({
      given: '↑ from the first result, then Enter',
      should: 'wrap to the last result and open the task list in Tasks',
      actual: [wrapped, router.pushed],
      expected: [['false', 'false', 'true'], ['/d-1/tasks/p-3']],
    });
  });

  test('a document', async () => {
    const { container } = setup();
    ctrlK(document.body);
    typeInto(field(container) as HTMLInputElement, 'road');
    await listed(container, 3);
    press(field(container) as HTMLInputElement, 'Enter');

    assert({
      given: 'Enter on the first result, a document',
      should: 'open it in Files',
      actual: router.pushed,
      expected: ['/d-1/files/p-1'],
    });
  });

  test('include all workspaces', async () => {
    const { web, container } = setup();
    ctrlK(document.body);
    typeInto(field(container) as HTMLInputElement, 'road');
    await listed(container, 3);
    const toggle = allWorkspaces(container);
    click(toggle);
    await settle(() => {
      if (!options(container).some((option) => option.text?.includes('Road planner'))) throw new Error('not every drive');
    });
    const rows = options(container).map((option) => option.text);
    const placeholder = field(container)?.placeholder;
    press(field(container) as HTMLInputElement, 'ArrowDown');
    useRetainedChatSelection.getState().select({ sessionId: null, conversationId: 'past', agentId: null, driveId: null, isReadOnly: false });
    press(field(container) as HTMLInputElement, 'Enter');

    assert({
      given: '"All workspaces" picked with "road" typed, then the agent picked',
      should:
        'ask every drive, list the pages the server answered with each one’s drive, then the people, and open the agent’s drive chat talking to it',
      actual: {
        ticked: toggle.getAttribute('aria-checked'),
        asked: searches(web),
        rows,
        placeholder,
        pushed: router.pushed,
        agent: getUiState().resources.chatAgent,
        overriding: useRetainedChatSelection.getState().selection,
      },
      expected: {
        overriding: null,
        ticked: 'true',
        asked: [
          '/api/mentions/search?q=road&types=page%2Cuser&driveId=d-1',
          '/api/mentions/search?q=road&types=page%2Cuser&crossDrive=true',
        ],
        rows: ['RoadmapAlpha↵', 'Road plannerBeta', 'Road Runner'],
        placeholder: 'Search all workspaces…',
        pushed: ['/d-2'],
        agent: { id: 'a-1', title: 'Road planner' },
      },
    });
  });

  test('a stage with no drive', async () => {
    const { web, container } = setup('/dm');
    ctrlK(document.body);
    const placeholder = field(container)?.placeholder;
    typeInto(field(container) as HTMLInputElement, 'road');
    await settle(() => {
      if (!container.textContent?.includes('No matches')) throw new Error('not answered');
    });

    assert({
      given: 'the palette opened from the DMs, which name no drive',
      should: 'search the viewer’s Home drive and say nothing matched',
      actual: [placeholder, searches(web)],
      expected: ['Search Home…', ['/api/mentions/search?q=road&types=page%2Cuser&driveId=home-1']],
    });
  });

  test('a failed search', async () => {
    const { container } = setup('/d-1', {
      [ALPHA_ROAD]: () => Response.json({ error: 'Internal Server Error' }, { status: 500 }),
    });
    ctrlK(document.body);
    typeInto(field(container) as HTMLInputElement, 'road');
    await settle(() => {
      if (!container.textContent?.includes('Search failed')) throw new Error('no failure');
    });
    press(field(container) as HTMLInputElement, 'Enter');

    assert({
      given: 'the search failing',
      should: 'say so, list nothing, and do nothing on Enter',
      actual: [options(container).length, router.pushed, dialog(container) === null],
      expected: [0, [], false],
    });
  });

  test('closing', async () => {
    const { container, composer } = setup();
    composer.focus();
    ctrlK(composer);
    typeInto(field(container) as HTMLInputElement, 'road');
    press(field(container) as HTMLInputElement, 'Escape');
    const afterEscape = [dialog(container) === null, document.activeElement === composer];
    composer.focus();
    ctrlK(composer);
    const reopenedEmpty = field(container)?.value;
    ctrlK(field(container) as HTMLInputElement);
    const afterToggle = [dialog(container) === null, document.activeElement === composer];
    ctrlK(composer);
    act(() => {
      (container.querySelector('[data-palette]') as HTMLElement).dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true }),
      );
    });

    assert({
      given: 'Escape, Ctrl-K again while open, and a press outside the sheet',
      should: 'close each time, give focus back to the composer, and reopen with an empty field',
      actual: [afterEscape, reopenedEmpty, afterToggle, dialog(container) === null, router.pushed],
      expected: [[true, true], '', [true, true], true, []],
    });
  });

  test('Tab switches the scope and focus stays in the field', () => {
    const { container } = setup();
    ctrlK(document.body);
    const input = field(container) as HTMLInputElement;
    const tab = (shiftKey: boolean) => {
      const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true });
      act(() => {
        input.dispatchEvent(event);
      });
      return [event.defaultPrevented, getUiState().resources.paletteAllDrives, document.activeElement === input];
    };
    const tabbed = tab(false);
    const shiftTabbed = tab(true);
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => {
      allWorkspaces(container).dispatchEvent(press);
    });

    assert({
      given: 'Tab, then Shift-Tab, in the field, then a press on a scope segment',
      should: 'switch to every drive and back, keeping focus in the field, and not let the press take focus',
      actual: [tabbed, shiftTabbed, press.defaultPrevented],
      expected: [
        [true, true, true],
        [true, false, true],
        true,
      ],
    });
  });

  test('recently updated pages with nothing typed', async () => {
    const { web, container } = setup('/d-1/files', { [ALPHA_RECENT]: answer([page('p-9', 'Meeting notes', 'DOCUMENT', 'd-1')]) });
    ctrlK(document.body);
    await listed(container, 1);
    const listedRows = options(container);
    const group = container.querySelector('[role="group"]')?.getAttribute('aria-label');
    press(field(container) as HTMLInputElement, 'Enter');

    assert({
      given: 'the palette opened in Alpha with nothing typed',
      should: 'ask for Alpha’s pages alone, list the recently updated ones highlighted from the top, and open one on Enter',
      actual: [searches(web), group, listedRows, router.pushed],
      expected: [
        ['/api/mentions/search?types=page&driveId=d-1'],
        'Recently updated',
        [{ text: 'Meeting notes↵', selected: 'true' }],
        ['/d-1/files/p-9'],
      ],
    });
  });

  test('the highlight is scrolled into view', async () => {
    const scrolled: string[] = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.textContent ?? '');
    };
    try {
      const { container } = setup();
      ctrlK(document.body);
      typeInto(field(container) as HTMLInputElement, 'road');
      await listed(container, 3);
      scrolled.length = 0;
      press(field(container) as HTMLInputElement, 'ArrowUp');
      assert({
        given: 'the highlight moved up from the first result, wrapping to the last',
        should: 'scroll the last result into view',
        actual: scrolled,
        expected: ['Road tasks↵'],
      });
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  test('the pointer', async () => {
    const { container } = setup();
    ctrlK(document.body);
    typeInto(field(container) as HTMLInputElement, 'road');
    await listed(container, 3);
    const rows = container.querySelectorAll<HTMLElement>('[role="option"]');
    act(() => {
      rows[2]?.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    const hovered = options(container).map((option) => option.selected);
    click(rows[1] as HTMLElement);

    assert({
      given: 'the pointer over the third result, then a click on the second',
      should: 'highlight the third, then open the second',
      actual: [hovered, router.pushed],
      expected: [['false', 'false', 'true'], ['/d-1/messages/p-2']],
    });
  });

  test('other shortcuts', () => {
    const { container, composer } = setup();
    const keys = [
      { key: 'k' },
      { key: 'k', metaKey: true },
      { key: 'Enter' },
      { key: 'k', ctrlKey: true, altKey: true },
    ].map((init) => {
      const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      act(() => {
        composer.dispatchEvent(event);
      });
      return event.defaultPrevented;
    });

    assert({
      given: 'K, ⌘K off a Mac, Enter and Ctrl-Alt-K in the composer',
      should: 'leave each to the composer and keep the palette closed',
      actual: [keys, dialog(container) === null],
      expected: [[false, false, false, false], true],
    });
  });
});

describe('CommandPalette and /account/hotkeys', () => {
  afterEach(() => {
    useHotkeyStore.getState().reset();
  });

  test('a rebound Search opens on its own keys', () => {
    useHotkeyStore.getState().setUserBindings([{ hotkeyId: 'navigation.search', binding: 'Ctrl+P' }]);
    const { container } = setup();
    const press = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      act(() => {
        document.body.dispatchEvent(event);
      });
      return event.defaultPrevented;
    };
    const ctrlKFired = press({ key: 'k', ctrlKey: true });
    const closedAfterCtrlK = dialog(container) === null;
    const ctrlPFired = press({ key: 'p', code: 'KeyP', ctrlKey: true });
    assert({
      given: 'Search bound to Ctrl-P on /account/hotkeys, then Ctrl-K and Ctrl-P',
      should: 'leave Ctrl-K alone and open the palette on Ctrl-P',
      actual: [ctrlKFired, closedAfterCtrlK, ctrlPFired, dialog(container) !== null],
      expected: [false, true, true, true],
    });
  });
});

describe('CommandPalette edge cases', () => {
  test('all workspaces before the drives are listed: results carry no drive name, and Enter on a person row opens nothing', async () => {
    const { container } = setup('/d-1/files', {}, null);
    ctrlK(document.body);
    typeInto(field(container) as HTMLInputElement, 'road');
    await listed(container, 3);
    click(allWorkspaces(container));
    await settle(() => {
      if (!options(container).some((option) => option.text?.includes('Road planner'))) throw new Error('not every drive');
    });
    const rows = options(container).map((option) => option.text);
    press(field(container) as HTMLInputElement, 'ArrowDown');
    press(field(container) as HTMLInputElement, 'ArrowDown');
    press(field(container) as HTMLInputElement, 'Enter');
    assert({
      given: 'every workspace searched while the drive list is still unknown, then Enter on the person row',
      should: 'list pages with no drive name and navigate nowhere',
      actual: [rows, router.pushed],
      expected: [['Roadmap↵', 'Road planner', 'Road Runner'], []],
    });
  });

  test('all workspaces: a result from a drive the viewer has no name for shows no drive name', async () => {
    const stranger = [page('x-1', 'Roadside', 'DOCUMENT', 'd-9')];
    const { container } = setup('/d-1/files', { [ALL_ROAD]: answer(stranger) });
    ctrlK(document.body);
    typeInto(field(container) as HTMLInputElement, 'road');
    await listed(container, 3);
    click(allWorkspaces(container));
    await settle(() => {
      if (!options(container).some((option) => option.text?.includes('Roadside'))) throw new Error('not every drive');
    });
    assert({ given: 'a result whose drive is not in the list', should: 'show the title alone', actual: options(container).map((option) => option.text), expected: ['Roadside↵'] });
  });

  test('opening from a focused non-HTML element does not try to give focus back to it', () => {
    const { container } = setup();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('tabindex', '0');
    document.body.append(svg);
    svg.focus();
    ctrlK(svg);
    const opened = dialog(container) !== null;
    ctrlK(svg);
    svg.remove();
    assert({ given: 'focus on an SVG when the palette opens', should: 'open and close without error', actual: [opened, dialog(container)], expected: [true, null] });
  });
});
