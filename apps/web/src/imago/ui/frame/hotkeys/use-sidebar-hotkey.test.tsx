// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { useHotkeyStore } from '@/stores/useHotkeyStore';
import { useSidebarHotkey } from './use-sidebar-hotkey';

afterEach(() => {
  cleanup();
  useHotkeyStore.getState().reset();
  document.body.replaceChildren();
});

const press = (init: KeyboardEventInit, target: EventTarget = document.body) => {
  const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event.defaultPrevented;
};

describe('useSidebarHotkey', () => {
  test('⌘B (Ctrl-B off Apple) toggles the sidebar, but stays bold in a rich-text editor', () => {
    let toggles = 0;
    renderHook(() => useSidebarHotkey(() => (toggles += 1)));
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    document.body.append(editor);
    const field = document.createElement('textarea');
    document.body.append(field);
    const handled = [press({ key: 'b', code: 'KeyB', ctrlKey: true }), press({ key: 'b', code: 'KeyB', ctrlKey: true }, editor), press({ key: 'b', code: 'KeyB', ctrlKey: true }, field)];
    assert({
      given: 'the toggle-sidebar key on the page, in a document editor, and in a plain text field',
      should: 'toggle on the page and in the field, and leave ⌘B to the editor’s bold',
      actual: [handled, toggles],
      expected: [[true, false, true], 2],
    });
  });

  test('a field that uses the key itself', () => {
    let toggles = 0;
    renderHook(() => useSidebarHotkey(() => (toggles += 1)));
    const composer = document.createElement('textarea');
    composer.addEventListener('keydown', (event) => event.preventDefault());
    document.body.append(composer);
    press({ key: 'b', code: 'KeyB', ctrlKey: true }, composer);
    assert({
      given: 'the toggle-sidebar key in a field that already handled it (the message composer’s bold)',
      should: 'leave the sidebar alone',
      actual: toggles,
      expected: 0,
    });
  });

  test('a binding chosen on /account/hotkeys', () => {
    useHotkeyStore.getState().setUserBindings([{ hotkeyId: 'navigation.toggle-sidebar', binding: 'Ctrl+Shift+S' }]);
    let toggles = 0;
    renderHook(() => useSidebarHotkey(() => (toggles += 1)));
    press({ key: 'b', code: 'KeyB', ctrlKey: true });
    press({ key: 'S', code: 'KeyS', ctrlKey: true, shiftKey: true });
    assert({
      given: 'Toggle Sidebar rebound to Ctrl-Shift-S, then Ctrl-B and Ctrl-Shift-S',
      should: 'toggle once, on the new binding',
      actual: toggles,
      expected: 1,
    });
  });
});
