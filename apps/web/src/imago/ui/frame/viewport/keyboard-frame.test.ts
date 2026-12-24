import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { keyboardFrameBox, keyboardRootVars } from './keyboard-frame';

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

describe('keyboardRootVars()', () => {
  test('overlays outside the frame read where the visible screen is', () => {
    assert({
      given: 'an 844px layout viewport with the keyboard leaving 500px, panned 40px down',
      should: 'publish the visible top and height, and the 304px the keyboard covers at the bottom',
      actual: keyboardRootVars(844, { top: 40, height: 500 }),
      expected: { '--visual-viewport-top': '40px', '--visual-viewport-height': '500px', '--keyboard-inset': '304px' },
    });
  });

  test('no keyboard publishes nothing, so every overlay falls back to the layout viewport', () => {
    assert({
      given: 'no keyboard frame',
      should: 'be null',
      actual: keyboardRootVars(844, null),
      expected: null,
    });
  });
});

describe('the home-indicator inset with the keyboard up', () => {
  test('retained surfaces drop --safe-bottom-offset while the keyboard is up', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const css = readFileSync(join(__dirname, '../../../../app/(imago)/theme/v3.css'), 'utf8');
    assert({
      given: 'a retained composer (a thread reply) padded by --safe-bottom-offset, with the root marked data-keyboard, or data-keyboard-over when the app’s keyboard lies over the frame',
      should: 'zero the offset on every retained surface the keyboard moves the end of, each of which defines its own copy, so no gap stays above the keyboard',
      actual: /:root\[data-keyboard\]\s+\.retained-ui,\s*:root\[data-keyboard-over\]\s+\.retained-ui:not\(\[data-tier\] \*\)\s*\{\s*--safe-bottom-offset:\s*0(px)?;/.test(css),
      expected: true,
    });
  });

  test('the app’s keyboard gets its room inside the thread’s content', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const read = (path: string) => readFileSync(join(__dirname, '../../../..', path), 'utf8');
    const css = read('app/(imago)/theme/v3.css');
    assert({
      given: 'a composer lifted over the app’s keyboard, and use-stick-to-bottom following its thread’s content',
      should: 'mark that content and give it a spacer as tall as the lift, which the library follows as growth',
      actual: [
        /<StickToBottom\.Content[^<]*data-keyboard-thread="gap-8"/.test(read('imago/retained/components/ai/ui/conversation.tsx')),
        /\[data-keyboard-over\] \[data-keyboard-thread\]::after \{[^}]*height: var\(--keyboard-room, 0px\)/.test(css),
      ],
      expected: [true, true],
    });
  });

  test('what the lift moves', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const css = readFileSync(join(__dirname, '../../../../app/(imago)/theme/v3.css'), 'utf8');
    const slides = [...css.matchAll(/:root\[data-keyboard-moving\]\s+:is\(([^{]*)\)\s*\{\s*transition-property: ([^;]*);/g)];
    const last = (mark: string) => slides.filter(([, marks]) => marks.includes(mark)).at(-1)?.[2].split(', ');
    assert({
      given: 'a rotation with the app’s keyboard up, which changes the composer’s padding as the lift measures it',
      should: 'slide the lift but not the padding of a composer or the dock, and keep a composer under the "Open pages" sheet (z-popover, 30)',
      actual: [
        ...['data-clears-home-indicator', 'data-keyboard-foot', 'data-phone-toolbar'].map((mark) => [
          last(mark)?.includes('translate'),
          last(mark)?.includes('padding-bottom'),
        ]),
        last("role='dialog'")?.includes('padding-bottom'),
        /\[data-keyboard-foot\] \{[^}]*z-index: 25;/.test(css),
      ],
      expected: [[true, false], [true, false], [true, false], true, true],
    });
  });

  test('phone-safe-bottom gives way to the keyboard', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const css = readFileSync(join(__dirname, '../../../../app/(imago)/theme/v3.css'), 'utf8');
    const utility = css.slice(css.indexOf('@utility phone-safe-bottom'), css.indexOf('@utility phone-safe-top'));
    assert({
      given: 'the phone-safe-bottom utility, inside a frame the shell marks data-keyboard',
      should: 'drop the home-indicator padding, which the keyboard covers, so the composer sits flush on the keyboard',
      actual: /\[data-keyboard\][^{]*&\s*\{\s*padding-bottom:\s*0/.test(utility),
      expected: true,
    });
  });
});
