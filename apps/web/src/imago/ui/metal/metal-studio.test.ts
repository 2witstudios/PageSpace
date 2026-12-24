// @vitest-environment jsdom
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { isDarkPage, linearOf, readMarkColor, readStudio, studioGains, tintStudio } from './metal-studio';

describe('linearOf()', () => {
  test('sRGB bytes', () => {
    assert({
      given: 'black, white and mid-grey bytes',
      should: 'return linear light',
      actual: linearOf([0, 255, 128]).map((v) => Math.round(v * 1000) / 1000),
      expected: [0, 1, 0.22],
    });
  });
});

describe('isDarkPage()', () => {
  test("the house pages", () => {
    assert({
      given: "PageSpace's light page and its dark page",
      should: 'tell them apart',
      actual: [isDarkPage(linearOf([253, 253, 254])), isDarkPage(linearOf([22, 22, 22]))],
      expected: [false, true],
    });
  });
});

describe('studioGains()', () => {
  test('per theme', () => {
    assert({
      given: 'a light page, then a dark one',
      should: 'reflect more on light so it reads as silver, and drop the contact shadow on dark',
      actual: [studioGains(false), studioGains(true)],
      expected: [
        { keyGain: 2.2, pageGain: 1, reflect: 0.86, shadow: 0.2 },
        { keyGain: 2.2, pageGain: 1.15, reflect: 0.6, shadow: 0 },
      ],
    });
  });
});

describe('readStudio()', () => {
  test('no 2D canvas to resolve colours', () => {
    const studio = readStudio(document);
    assert({
      given: 'a document that cannot resolve colours to bytes (jsdom has no canvas)',
      should: 'read black and use the dark studio, leaving no probe behind',
      actual: [studio.sky, studio.floor, studio.reflect, document.body.children.length],
      expected: [[0, 0, 0], [0, 0, 0], 0.6, 0],
    });
  });
});

describe('tintStudio()', () => {
  const grey = [0.5, 0.5, 0.5] as const;
  const studio = { sky: grey, room: grey, warm: grey, flag: grey, rim: grey, key: grey, floor: grey, ...studioGains(false) };
  const spread = ([r, g, b]: readonly [number, number, number]) => Math.max(r, g, b) - Math.min(r, g, b);

  test('a colour', () => {
    const red = tintStudio(studio, [0.4, 0.04, 0.04]);
    assert({
      given: 'a silver studio and a deep red',
      should: 'redden the bands most and the softboxes least, keep the brightest channel, light the depths, leave the page alone, and reflect as on a light page in either theme',
      actual: {
        order: spread(red.sky) > spread(red.rim) && spread(red.rim) > spread(red.key) && spread(red.key) > 0,
        peak: Math.round(red.sky[0] * 1000) / 1000,
        depths: red.room[0] > studio.room[0] && red.flag[0] > studio.flag[0],
        rest: [red.floor, red.reflect, tintStudio({ ...studio, ...studioGains(true) }, [0.4, 0.04, 0.04]).reflect],
      },
      expected: { order: true, peak: 0.5, depths: true, rest: [grey, 0.86, 0.86] },
    });
  });

  test('a colour that cannot be read', () => {
    assert({
      given: 'black, as jsdom reads any token',
      should: 'still return finite light',
      actual: tintStudio(studio, readMarkColor(document, 'red')).sky.every(Number.isFinite),
      expected: true,
    });
  });
});
