// @vitest-environment jsdom
import { createElement as h } from 'react';
import { afterEach, describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '../../test-support/dom';
import { stageFor } from '../stage/stage';
import { renderPhoneShell } from './phone-shell.render';

afterEach(unmountAll);

const shell = (drawer = false) =>
  mount(
    renderPhoneShell({
      stage: stageFor('/d1/files'),
      hydrated: true,
      screen: h('p', null, 'screen'),
      drawer: drawer ? h('div', { 'data-slot': 'phone-drawer' }) : null,
      palette: null,
    }),
  );

const classesOf = (element: Element | null | undefined): string[] => element?.getAttribute('class')?.split(' ') ?? [];

describe('renderPhoneShell() safe areas', () => {
  test('the frame clears the notch and follows the dynamic viewport', () => {
    const frame = shell().querySelector('[data-tier="phone"]');
    assert({
      given: 'the phone frame',
      should: 'pad by the top and side insets and fill 100dvh',
      actual: [classesOf(frame).includes('phone-safe-frame'), classesOf(frame).includes('h-dvh')],
      expected: [true, true],
    });
  });

  test('the screen runs to the bottom edge', () => {
    const frame = shell(true);
    assert({
      given: 'the phone frame with its drawer open',
      should: 'draw no bottom bar, leave the home indicator to each screen, and draw the drawer over the screen',
      actual: [
        frame.querySelector('[data-slot="phone-bar"]'),
        classesOf(frame.querySelector('main')).includes('phone-safe-bottom'),
        frame.querySelector('main + [data-slot="phone-drawer"]') !== null,
      ],
      expected: [null, false, true],
    });
  });
});
