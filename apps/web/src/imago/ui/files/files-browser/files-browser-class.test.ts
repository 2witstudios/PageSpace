import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwind from '@tailwindcss/postcss';
import postcss from 'postcss';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import * as browser from './files-browser-class';
import { rowCheckboxClass, rowClass, selectToggleClass, tileCheckClass, tileClass, tileMoreClass, tileShellClass } from './files-browser-class';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '../../../../app/(imago)');

/** The real globals.css compiled with exactly the given candidate classes. */
const compile = async (classes: readonly string[]): Promise<string> => {
  const source = `${readFileSync(join(appDir, 'globals.css'), 'utf8')}\n@source inline("${classes.join(' ')}");`;
  const result = await postcss([tailwind({ base: join(appDir, '..', '..') }) as postcss.AcceptedPlugin]).process(source, {
    from: join(appDir, 'globals.files-browser.css'),
  });
  return result.css;
};

const selectorOf = (cls: string): string => `.${cls.replace(/[:/.]/g, (char) => `\\${char}`)}`;

const row = 'border-b border-hairline outline-none transition-colors duration-120 hover:bg-tint focus-within:bg-tint';

describe('files browser rows and tiles (IMX-6.3, 6.9)', () => {
  test('exact classes', () => {
    assert({
      given: 'a resting row, a folder under dragged pages, a pending row, the checkbox, a tile and its corners, and Select',
      should: 'keep the reviewed class lists',
      actual: [
        rowClass(false, false),
        rowClass(false, true),
        rowClass(true, false),
        rowCheckboxClass,
        tileShellClass,
        tileMoreClass,
        tileCheckClass,
        tileClass(true),
        selectToggleClass(true),
        selectToggleClass(false),
      ],
      expected: [
        row,
        `${row} bg-accent-soft`,
        `${row} opacity-60`,
        'size-4 flex-none cursor-pointer accent-accent-deep',
        'relative outline-none',
        'absolute top-1 right-1',
        'absolute top-2 left-2',
        'flex flex-col items-center gap-2 rounded-lg px-1 pb-2 pt-2 text-ink no-underline hover:bg-tint bg-accent-soft',
        'h-8 cursor-pointer rounded-md border-0 px-2 text-sm transition-colors bg-fill text-ink',
        'h-8 cursor-pointer rounded-md border-0 px-2 text-sm transition-colors bg-transparent text-ink-muted hover:text-ink',
      ],
    });
  });

  test('every class the browser emits resolves against the theme', async () => {
    const lists = Object.values(browser).flatMap((value) => {
      if (typeof value === 'string') return [value];
      if (typeof value === 'function') return [true, false].flatMap((a) => [true, false].map((b) => (value as (x: boolean, y: boolean) => string)(a, b)));
      return [];
    });
    const classes = lists.flatMap((list) => list.split(' ')).filter((cls, index, all) => cls !== '' && all.indexOf(cls) === index);
    const css = await compile(classes);
    assert({
      given: `the ${classes.length} classes the files browser emits`,
      should: 'each generate a rule from the token-locked theme',
      actual: classes.filter((cls) => !css.includes(selectorOf(cls))),
      expected: [],
    });
  });
});
