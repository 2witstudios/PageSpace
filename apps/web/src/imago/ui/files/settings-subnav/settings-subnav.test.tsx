// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { click, mount, unmountAll } from '@/imago/ui/test-support/dom';
import { tierQueries } from '@/imago/ui/frame/viewport/viewport-tier';
import { SettingsSubnav, type SettingsSubnavItem } from './settings-subnav';
import { useSettingsSubnavStore } from './settings-subnav-store';

type Key = 'behavior' | 'access' | 'tools';

const items: readonly SettingsSubnavItem<Key>[] = [
  { key: 'behavior', title: 'Behavior', description: 'Model and instructions' },
  { key: 'access', title: 'Access', description: 'Drive membership' },
  { key: 'tools', title: 'Tools', description: 'Sandbox and default tools' },
];

const nav = (container: HTMLElement): HTMLElement | null => container.querySelector('nav[aria-label="Agent settings"]');
const rows = (container: HTMLElement): HTMLButtonElement[] =>
  Array.from(nav(container)?.querySelectorAll<HTMLButtonElement>('button:not([aria-label])') ?? []);
const button = (container: HTMLElement, label: string): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

const onPhone = (): void => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === tierQueries[0],
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
};

const render = (selected: Key = 'behavior', onSelect = vi.fn()) =>
  mount(
    <SettingsSubnav<Key> navLabel="Agent settings" heading="Settings" items={items} selected={selected} onSelect={onSelect}>
      <div data-testid="form">Behavior form</div>
    </SettingsSubnav>,
  );

beforeEach(() => {
  useSettingsSubnavStore.setState({ open: true });
});

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('SettingsSubnav', () => {
  test('renders a persistent nav named by the caller with one row per category', () => {
    const container = render();
    assert({
      given: 'a settings area with three categories',
      should: 'render a nav with the given aria-label listing the rows in order',
      actual: rows(container).map((row) => row.textContent),
      expected: ['BehaviorModel and instructions', 'AccessDrive membership', 'ToolsSandbox and default tools'],
    });
  });

  test('marks only the selected row with aria-current', () => {
    const container = render('access');
    assert({
      given: 'the Access category selected',
      should: 'put aria-current="page" on the Access row alone',
      actual: rows(container).map((row) => row.getAttribute('aria-current')),
      expected: [null, 'page', null],
    });
  });

  test('passes a row click to onSelect with its key', () => {
    const onSelect = vi.fn();
    const container = render('behavior', onSelect);
    const tools = rows(container)[2];
    if (tools) click(tools);
    assert({
      given: 'a click on the Tools row',
      should: 'report the tools key to the host',
      actual: onSelect.mock.calls,
      expected: [['tools']],
    });
  });

  test('draws the selected category form to the right of the nav', () => {
    const container = render();
    assert({
      given: 'a settings area with a form child',
      should: 'render the form beside the nav, not inside it',
      actual: { inNav: nav(container)?.querySelector('[data-testid="form"]') ?? null, rendered: container.querySelector('[data-testid="form"]') !== null },
      expected: { inNav: null, rendered: true },
    });
  });

  test('collapses to a Show settings menu button when Close settings menu is pressed', () => {
    const container = render();
    const close = button(container, 'Close settings menu');
    if (close) click(close);
    assert({
      given: 'the nav open and Close settings menu pressed',
      should: 'remove the nav and offer a Show settings menu button in the area head',
      actual: { nav: nav(container), show: button(container, 'Show settings menu') !== null, store: useSettingsSubnavStore.getState().open },
      expected: { nav: null, show: true, store: false },
    });
  });

  test('keeps the form on screen while collapsed', () => {
    useSettingsSubnavStore.setState({ open: false });
    const container = render();
    assert({
      given: 'a collapsed sub-nav',
      should: 'keep the selected form rendered and the heading in the area head',
      actual: {
        form: container.querySelector('[data-testid="form"]') !== null,
        heading: container.textContent?.includes('Settings') ?? false,
      },
      expected: { form: true, heading: true },
    });
  });

  test('reopens from Show settings menu', () => {
    useSettingsSubnavStore.setState({ open: false });
    const container = render();
    const show = button(container, 'Show settings menu');
    if (show) click(show);
    assert({
      given: 'a collapsed sub-nav and Show settings menu pressed',
      should: 'reopen the nav and return to the Close settings menu control',
      actual: { nav: nav(container) !== null, close: button(container, 'Close settings menu') !== null, store: useSettingsSubnavStore.getState().open },
      expected: { nav: true, close: true, store: true },
    });
  });
});

/** What a phone shows: the list, or the form with the way back. The form stays in the page behind the list. */
const screen = (container: HTMLElement) => {
  const form = container.querySelector('[data-testid="form"]');
  return { list: nav(container) !== null, form: form !== null && form.closest('.hidden') === null, mounted: form !== null };
};

describe('SettingsSubnav on a phone', () => {
  beforeEach(onPhone);

  test('starts on the list alone', () => {
    const container = render();
    assert({
      given: 'settings opened on a phone',
      should: 'show only the category list, whatever the desktop nav was left at',
      actual: screen(container),
      expected: { list: true, form: false, mounted: true },
    });
  });

  test('opens a picked category over the list, and goes back', () => {
    const onSelect = vi.fn();
    const container = render('tools', onSelect);
    const form = container.querySelector('[data-testid="form"]');
    const tools = rows(container)[2];
    if (tools) click(tools);
    const picked = { ...screen(container), focus: document.activeElement?.getAttribute('aria-label') };
    const back = button(container, 'Show settings menu');
    if (back) click(back);
    assert({
      given: 'the Tools row pressed, then the back control',
      should: 'show the form alone, then the list, moving focus along and keeping the same form mounted',
      actual: {
        calls: onSelect.mock.calls,
        picked,
        returned: screen(container),
        focus: document.activeElement === rows(container)[2],
        sameForm: container.querySelector('[data-testid="form"]') === form,
      },
      expected: {
        calls: [['tools']],
        picked: { list: false, form: true, mounted: true, focus: 'Show settings menu' },
        returned: { list: true, form: false, mounted: true },
        focus: true,
        sameForm: true,
      },
    });
  });

  test('opens on the form when the address names a category', () => {
    const container = mount(
      <SettingsSubnav<Key> navLabel="Agent settings" heading="Settings" items={items} selected="tools" onSelect={vi.fn()} linked>
        <div data-testid="form">Tools form</div>
      </SettingsSubnav>,
    );
    assert({
      given: 'a link to one category',
      should: 'show its form, not the list',
      actual: screen(container),
      expected: { list: false, form: true, mounted: true },
    });
  });
});

/** A window that can cross the phone's width: `turn` changes the match and tells every listener, as a browser does. */
const turnable = (phone: boolean) => {
  const listeners = new Set<() => void>();
  let narrow = phone;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: narrow && query === tierQueries[0],
    addEventListener: (_: string, notify: () => void) => listeners.add(notify),
    removeEventListener: (_: string, notify: () => void) => listeners.delete(notify),
  }));
  return (next: boolean): void => act(() => {
    narrow = next;
    listeners.forEach((notify) => notify());
  });
};

const editable = () =>
  mount(
    <SettingsSubnav<Key> navLabel="Agent settings" heading="Settings" items={items} selected="tools" onSelect={vi.fn()}>
      <input data-testid="form" />
    </SettingsSubnav>,
  );
const field = (container: HTMLElement) => container.querySelector<HTMLInputElement>('[data-testid="form"]');

describe('SettingsSubnav as the window crosses the phone width', () => {
  test('keeps the form and its unsaved text when a phone turns to landscape and back', () => {
    const turn = turnable(true);
    const container = editable();
    const tools = rows(container)[2];
    if (tools) click(tools);
    const before = field(container);
    if (before) before.value = 'unsaved';
    const seen = () => ({ same: field(container) === before, value: field(container)?.value, list: nav(container) !== null });
    turn(false);
    const wide = seen();
    turn(true);
    assert({
      given: 'a form open on a phone with unsaved text, turned wide and back',
      should: 'keep the same field and text both ways, and come back to the form rather than the list',
      actual: { wide, back: { ...seen(), shown: screen(container).form } },
      expected: {
        wide: { same: true, value: 'unsaved', list: true },
        back: { same: true, value: 'unsaved', list: false, shown: true },
      },
    });
  });

  test('keeps the form and its unsaved text when a wide window narrows and widens', () => {
    const turn = turnable(false);
    const container = editable();
    const before = field(container);
    if (before) before.value = 'unsaved';
    const seen = () => ({ same: field(container) === before, value: field(container)?.value });
    turn(true);
    const narrow = { ...seen(), shown: screen(container).form };
    turn(false);
    assert({
      given: 'a wide window with unsaved text, narrowed to a phone and widened',
      should: 'keep the same field and text both ways, with the form still on screen when narrow',
      actual: { narrow, wide: seen() },
      expected: { narrow: { same: true, value: 'unsaved', shown: true }, wide: { same: true, value: 'unsaved' } },
    });
  });

  test('comes back to the form once it was used at the wide width', () => {
    const turn = turnable(true);
    const container = editable();
    const start = screen(container).list;
    turn(false);
    turn(true);
    const untouched = screen(container).list;
    turn(false);
    act(() => field(container)?.focus());
    turn(true);
    assert({
      given: 'the phone list turned wide and back, first untouched and then with a field focused',
      should: 'return to the list, then to the form being used',
      actual: { start, untouched, used: screen(container) },
      expected: { start: true, untouched: true, used: { list: false, form: true, mounted: true } },
    });
  });
});

describe('useSettingsSubnavStore', () => {
  test('starts open', () => {
    useSettingsSubnavStore.setState({ open: true });
    assert({
      given: 'the store on its own',
      should: 'default to an open nav, as the board shows',
      actual: useSettingsSubnavStore.getInitialState().open,
      expected: true,
    });
  });
});
