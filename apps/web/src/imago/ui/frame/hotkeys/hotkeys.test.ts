import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { getHotkeyDefinition } from '@/lib/hotkeys/registry';
import { resolvePlatformBinding } from '@/imago/retained/stores/useHotkeyStore';
import { firesHotkey, tabHotkeyOf, type BindingOf, type HotkeyEvent } from './hotkeys';

const key = (overrides: Partial<HotkeyEvent> = {}): HotkeyEvent => ({
  key: 'k',
  code: 'KeyK',
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  isComposing: false,
  ...overrides,
});

/** Classic's defaults on a Mac or iPad (`Meta` is ⌘), or elsewhere (`Meta` becomes Ctrl). */
const defaults =
  (mac: boolean): BindingOf =>
  (id) =>
    resolvePlatformBinding(getHotkeyDefinition(id)?.defaultBinding ?? '', mac);

describe('firesHotkey()', () => {
  test('the palette on its default binding', () => {
    const mac = defaults(true);
    const pc = defaults(false);
    assert({
      given: '⌘K, ⌘K with caps lock, Ctrl-K, ⌘⌥K and ⌘K mid-composition on a Mac or iPad; Ctrl-K, Ctrl-Shift-K and Win-K elsewhere',
      should: 'open only for ⌘K (caps or not) on Apple and Ctrl-K elsewhere, leaving the Mac’s Ctrl-K to the field',
      actual: [
        firesHotkey('navigation.search', key({ metaKey: true }), mac),
        firesHotkey('navigation.search', key({ metaKey: true, key: 'K' }), mac),
        firesHotkey('navigation.search', key({ ctrlKey: true }), mac),
        firesHotkey('navigation.search', key({ metaKey: true, altKey: true }), mac),
        firesHotkey('navigation.search', key({ metaKey: true, isComposing: true }), mac),
        firesHotkey('navigation.search', key({ ctrlKey: true }), pc),
        firesHotkey('navigation.search', key({ ctrlKey: true, shiftKey: true }), pc),
        firesHotkey('navigation.search', key({ metaKey: true }), pc),
      ],
      expected: [true, true, false, false, false, true, false, false],
    });
  });

  test('a binding chosen on /account/hotkeys', () => {
    const custom: BindingOf = (id) => (id === 'navigation.search' ? 'Meta+P' : defaults(true)(id));
    const off: BindingOf = (id) => (id === 'navigation.search' ? '' : defaults(true)(id));
    assert({
      given: 'search rebound to ⌘P, then turned off',
      should: 'open on ⌘P and no longer on ⌘K; and on nothing once off',
      actual: [
        firesHotkey('navigation.search', key({ metaKey: true, key: 'p', code: 'KeyP' }), custom),
        firesHotkey('navigation.search', key({ metaKey: true }), custom),
        firesHotkey('navigation.search', key({ metaKey: true }), off),
      ],
      expected: [true, false, false],
    });
  });
});

describe('tabHotkeyOf()', () => {
  const mac = defaults(true);

  test('classic’s tab keys', () => {
    assert({
      given: 'Ctrl-Tab, Ctrl-Shift-Tab, ⌘1, ⌘9, ⌘W and Alt-T (a † on a Mac) outside a field',
      should: 'step to the next and previous tab, go to the first and ninth, close the active one, and open a new one',
      actual: [
        tabHotkeyOf(key({ key: 'Tab', code: 'Tab', ctrlKey: true }), false, mac),
        tabHotkeyOf(key({ key: 'Tab', code: 'Tab', ctrlKey: true, shiftKey: true }), false, mac),
        tabHotkeyOf(key({ key: '1', code: 'Digit1', metaKey: true }), false, mac),
        tabHotkeyOf(key({ key: '9', code: 'Digit9', metaKey: true }), false, mac),
        tabHotkeyOf(key({ key: 'w', code: 'KeyW', metaKey: true }), false, mac),
        tabHotkeyOf(key({ key: '†', code: 'KeyT', altKey: true }), false, mac),
      ],
      expected: [
        { kind: 'step', step: 1 },
        { kind: 'step', step: -1 },
        { kind: 'go', index: 0 },
        { kind: 'go', index: 8 },
        { kind: 'close' },
        { kind: 'new' },
      ],
    });
  });

  test('in a text field', () => {
    assert({
      given: '⌘W, Alt-T and Ctrl-Tab while typing, and a plain W',
      should: 'leave ⌘W and Alt-T to the field (as classic does) but still step tabs; a plain key is nothing',
      actual: [
        tabHotkeyOf(key({ key: 'w', code: 'KeyW', metaKey: true }), true, mac),
        tabHotkeyOf(key({ key: '†', code: 'KeyT', altKey: true }), true, mac),
        tabHotkeyOf(key({ key: 'Tab', code: 'Tab', ctrlKey: true }), true, mac),
        tabHotkeyOf(key({ key: 'w', code: 'KeyW' }), false, mac),
      ],
      expected: [null, null, { kind: 'step', step: 1 }, null],
    });
  });
});
