import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { CLOSED_KEYBOARD, keyboardState } from './keyboard-state';

describe('keyboardState()', () => {
  test('no keyboard', () => {
    assert({
      given: 'a visual viewport as tall as the layout viewport',
      should: 'be closed',
      actual: keyboardState(844, { height: 844, offsetTop: 0, scale: 1 }),
      expected: CLOSED_KEYBOARD,
    });
  });

  test('an on-screen keyboard', () => {
    assert({
      given: 'iOS’s keyboard leaving 494px of an 844px screen, panned 40px down',
      should: 'be open at the height it covers the layout viewport’s foot (the inset the phone frame uses)',
      actual: keyboardState(844, { height: 494, offsetTop: 40, scale: 1 }),
      expected: { open: true, height: 310 },
    });
  });

  test('an iPad’s accessory bar over an external keyboard', () => {
    assert({
      given: 'a 55px shortcut bar, which is all an iPad shows with a hardware keyboard attached',
      should: 'be closed, as classic’s keyboardWillShow treated anything under 100px',
      actual: keyboardState(1024, { height: 969, offsetTop: 0, scale: 1 }),
      expected: CLOSED_KEYBOARD,
    });
  });

  test('a pinch zoom', () => {
    assert({
      given: 'a visual viewport shrunk by a 2x pinch zoom, not a keyboard',
      should: 'be closed',
      actual: keyboardState(844, { height: 422, offsetTop: 0, scale: 2 }),
      expected: CLOSED_KEYBOARD,
    });
  });

  test('no visual viewport', () => {
    assert({
      given: 'a browser without visualViewport',
      should: 'be closed',
      actual: keyboardState(844, null),
      expected: CLOSED_KEYBOARD,
    });
  });
});
