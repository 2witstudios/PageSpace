import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwind from '@tailwindcss/postcss';
import postcss from 'postcss';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import {
  objectMenuAnchorClass,
  objectMenuIconClass,
  objectMenuItemClass,
  objectMenuRowClass,
  objectMenuSeparatorClass,
  objectMenuTriggerClass,
} from './object-menu-class';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '../../../../app/(imago)');
const appRoot = join(appDir, '..', '..');

/** The real globals.css compiled with exactly the given candidate classes. */
const compile = async (classes: readonly string[]): Promise<string> => {
  const source = `${readFileSync(join(appDir, 'globals.css'), 'utf8')}\n@source inline("${classes.join(' ')}");`;
  const result = await postcss([tailwind({ base: appRoot }) as postcss.AcceptedPlugin]).process(source, {
    from: join(appDir, 'globals.object-menu.css'),
  });
  return result.css;
};

const selectorOf = (cls: string): string => `.${cls.replace(/[:/.[\]=]/g, (char) => `\\${char}`)}`;

const unique = (lists: readonly string[]): readonly string[] =>
  lists.flatMap((list) => list.split(' ')).filter((cls, index, all) => cls !== '' && all.indexOf(cls) === index);

describe('object menu classes', () => {
  test('exact strings', () => {
    assert({
      given: 'the row, its ⋯, a separator, a danger item and an icon',
      should: 'keep the reviewed class lists',
      actual: [objectMenuRowClass, objectMenuTriggerClass, objectMenuSeparatorClass, objectMenuItemClass(true), objectMenuItemClass(false), objectMenuIconClass, objectMenuAnchorClass],
      expected: [
        'group touch-callout-none',
        'inline-flex size-8 flex-none cursor-pointer items-center justify-center rounded-md bg-transparent text-ink-muted opacity-0 transition-opacity duration-120 ease-standard hover:bg-surface-overlay hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 aria-expanded:opacity-100 touch:opacity-100',
        'my-1 h-px bg-hairline',
        'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-row-y text-left text-sm no-underline outline-none hover:bg-surface-overlay hover:no-underline focus-visible:bg-surface-overlay data-highlighted:bg-surface-overlay data-disabled:cursor-default data-disabled:opacity-40 text-status-danger',
        'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-row-y text-left text-sm no-underline outline-none hover:bg-surface-overlay hover:no-underline focus-visible:bg-surface-overlay data-highlighted:bg-surface-overlay data-disabled:cursor-default data-disabled:opacity-40 text-ink',
        'flex-none text-ink-muted',
        'sr-only',
      ],
    });
  });

  test('every class resolves against the token-locked theme', async () => {
    const classes = unique([objectMenuRowClass, objectMenuTriggerClass, objectMenuSeparatorClass, objectMenuItemClass(true), objectMenuItemClass(false), objectMenuIconClass]);
    const css = await compile(classes);
    assert({
      given: `the ${classes.length} classes the object menu emits`,
      should: 'each generate a rule',
      actual: classes.filter((cls) => !css.includes(selectorOf(cls))),
      expected: [],
    });
  });

  test('the ⋯ is always shown on a touch screen', async () => {
    const css = await compile(['touch:opacity-100']);
    assert({
      given: 'the touch variant',
      should: 'cover a coarse pointer and the data-pointer stamp',
      actual: [/pointer: coarse/.test(css), /data-pointer='coarse'|data-pointer="coarse"|data-pointer=coarse/.test(css)],
      expected: [true, true],
    });
  });
});
