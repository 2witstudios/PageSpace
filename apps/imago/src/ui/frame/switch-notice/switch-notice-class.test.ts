import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwind from '@tailwindcss/postcss';
import postcss from 'postcss';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import * as classes from './switch-notice-class';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '../../../app');
const appRoot = join(appDir, '..', '..');

/** The real globals.css compiled with exactly the given candidate classes. */
const compile = async (candidates: readonly string[]): Promise<string> => {
  const source = `${readFileSync(join(appDir, 'globals.css'), 'utf8')}\n@source inline("${candidates.join(' ')}");`;
  const result = await postcss([tailwind({ base: appRoot }) as postcss.AcceptedPlugin]).process(source, {
    from: join(appDir, 'globals.switch-notice.css'),
  });
  return result.css;
};

const selectorOf = (cls: string): string => `.${cls.replace(/[:/.[\],]/g, (char) => `\\${char}`)}`;

describe('switch notice classes', () => {
  test('every class resolves', async () => {
    const all = Object.values(classes)
      .flatMap((list) => list.split(' '))
      .filter((cls, index, list) => list.indexOf(cls) === index);
    const css = await compile(all);
    assert({
      given: `the ${all.length} classes the switch notice emits`,
      should: 'each generate a rule from the token-locked theme',
      actual: all.filter((cls) => !css.includes(selectorOf(cls))),
      expected: [],
    });
  });

  test('the placement', () => {
    const list = classes.switchNoticeClass.split(' ');
    assert({
      given: 'the card on a desktop and on a phone',
      should: "sit bottom left beside the rail, clear of the docked Imago pane's composer, and below a phone's notch",
      actual: [
        ['bottom-4', 'left-rail-width', 'ml-4'].every((cls) => list.includes(cls)),
        list.some((cls) => cls === 'right-4'),
        list.includes('phone:phone-safe-float-top'),
        list.includes('phone:top-4'),
      ],
      expected: [true, false, true, false],
    });
  });

  test('the entrance', () => {
    assert({
      given: 'the card',
      should: 'rise in once on the pane ease, and not at all under reduced motion',
      actual: ['starting:translate-y-2', 'starting:opacity-0', 'ease-pane', 'motion-reduce:transition-none'].every((cls) =>
        classes.switchNoticeClass.split(' ').includes(cls),
      ),
      expected: true,
    });
  });
});
