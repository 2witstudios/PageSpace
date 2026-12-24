// @vitest-environment jsdom
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { focusFirstMenuItem, menuStep, moveMenuFocus } from './menu-keys';

describe('menuStep()', () => {
  test('arrows wrap, Home and End jump', () => {
    assert({
      given: 'three items with focus on the last, the first, then on none',
      should: 'wrap Down to the first and Up to the last, jump Home and End, and start Down at the first',
      actual: [
        menuStep('ArrowDown', 2, 3),
        menuStep('ArrowUp', 0, 3),
        menuStep('Home', 1, 3),
        menuStep('End', 0, 3),
        menuStep('ArrowDown', -1, 3),
        menuStep('ArrowUp', -1, 3),
      ],
      expected: [0, 2, 0, 2, 0, 2],
    });
  });

  test('keys that do not move', () => {
    assert({
      given: 'a letter, Enter, and an empty menu',
      should: 'move nowhere',
      actual: [menuStep('a', 0, 3), menuStep('Enter', 0, 3), menuStep('ArrowDown', -1, 0)],
      expected: [null, null, null],
    });
  });
});

const menu = (): HTMLElement => {
  document.body.innerHTML = `<ul role="menu">
    <li role="none"><span role="menuitem" aria-disabled="true">Off</span></li>
    <li role="none"><a role="menuitem" href="/a">A</a></li>
    <li role="none"><a role="menuitem" href="/b">B</a></li>
  </ul>`;
  const root = document.querySelector<HTMLElement>('[role="menu"]');
  if (root === null) throw new Error('no menu');
  return root;
};

describe('moveMenuFocus()', () => {
  test('walks the enabled items', () => {
    const root = menu();
    const seen: (string | null | undefined)[] = [];
    focusFirstMenuItem(root);
    seen.push(document.activeElement?.textContent);
    const moved = moveMenuFocus(root, 'ArrowDown');
    seen.push(document.activeElement?.textContent);
    moveMenuFocus(root, 'ArrowDown');
    seen.push(document.activeElement?.textContent);
    const ignored = moveMenuFocus(root, 'x');
    assert({
      given: 'a menu whose first item is disabled, opened and walked down twice, then a letter',
      should: 'start on the first enabled item, wrap past the disabled one, and report which keys it handled',
      actual: [seen, moved, ignored],
      expected: [['A', 'B', 'A'], true, false],
    });
  });
});
