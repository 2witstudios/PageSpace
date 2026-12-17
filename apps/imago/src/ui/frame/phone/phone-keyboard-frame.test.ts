import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { keyboardFrameBox } from './phone-keyboard-frame';

describe('keyboardFrameBox()', () => {
  test('the frame follows the visual viewport while a keyboard covers the layout one', () => {
    assert({
      given: 'an 844px layout viewport and iOS Safari’s keyboard up (a 500px visual viewport), then the page panned 40px down',
      should: 'size the frame to the 500px that stay visible, from the top of what is visible',
      actual: [keyboardFrameBox(844, { height: 500, offsetTop: 0 }), keyboardFrameBox(844, { height: 500, offsetTop: 40 })],
      expected: [
        { top: 0, height: 500 },
        { top: 40, height: 500 },
      ],
    });
  });

  test('no keyboard: the frame fills the dynamic viewport as it always has', () => {
    assert({
      given: 'a visual viewport as tall as the layout one, a taller one, and none at all',
      should: 'leave the frame alone',
      actual: [
        keyboardFrameBox(844, { height: 844, offsetTop: 0 }),
        keyboardFrameBox(844, { height: 900, offsetTop: 0 }),
        keyboardFrameBox(844, null),
      ],
      expected: [null, null, null],
    });
  });

  test('a pinch zoom is not a keyboard', () => {
    assert({
      given: 'a page pinch-zoomed to 2x, so the visual viewport is half the layout one',
      should: 'leave the frame alone rather than shrink it under the zoom',
      actual: keyboardFrameBox(844, { height: 422, offsetTop: 200, scale: 2 }),
      expected: null,
    });
  });

  test('fractional viewports round to whole pixels', () => {
    assert({
      given: 'a 499.6px visual viewport panned 40.4px',
      should: 'round both',
      actual: keyboardFrameBox(844, { height: 499.6, offsetTop: 40.4, scale: 1 }),
      expected: { top: 40, height: 500 },
    });
  });
});

describe('the home-indicator inset with the keyboard up', () => {
  test('phone-safe-bottom gives way to the keyboard', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const css = readFileSync(join(__dirname, '../../../app/theme/v3.css'), 'utf8');
    const utility = css.slice(css.indexOf('@utility phone-safe-bottom'), css.indexOf('@utility phone-safe-top'));
    assert({
      given: 'the phone-safe-bottom utility, inside a frame the shell marks data-keyboard',
      should: 'drop the home-indicator padding, which the keyboard covers, so the composer sits flush on the keyboard',
      actual: /\[data-keyboard\][^{]*&\s*\{\s*padding-bottom:\s*0/.test(utility),
      expected: true,
    });
  });
});
