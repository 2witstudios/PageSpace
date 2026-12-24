import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwind from '@tailwindcss/postcss';
import postcss from 'postcss';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import * as classes from './switch-notice-class';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '../../../../app/(imago)');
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
      given: "the card in the shell's banner slot, above the tab bar",
      should: 'sit in the flow, covering nothing (no rail menu, no composer), never floating over the frame',
      actual: [list.some((cls) => ['fixed', 'absolute'].includes(cls) || cls.startsWith('z-')), list.includes('flex-none')],
      expected: [false, true],
    });
  });

  test('the entrance', () => {
    assert({
      given: 'the card',
      should: 'rise in once on the pane ease, and not at all under reduced motion',
      actual: ['starting:-translate-y-1', 'starting:opacity-0', 'ease-pane', 'motion-reduce:transition-none'].every((cls) =>
        classes.switchNoticeClass.split(' ').includes(cls),
      ),
      expected: true,
    });
  });
});
