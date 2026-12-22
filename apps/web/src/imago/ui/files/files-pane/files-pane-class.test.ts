import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwind from '@tailwindcss/postcss';
import postcss from 'postcss';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { filesFilterClass, filesNoteClass, filesTreeClass } from './files-pane-class';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '../../../../app/(imago)');

/** The real globals.css compiled with exactly the given candidate classes. */
const compile = async (classes: readonly string[]): Promise<string> => {
  const source = `${readFileSync(join(appDir, 'globals.css'), 'utf8')}\n@source inline("${classes.join(' ')}");`;
  const result = await postcss([tailwind({ base: join(appDir, '..', '..') }) as postcss.AcceptedPlugin]).process(source, {
    from: join(appDir, 'globals.files-pane.css'),
  });
  return result.css;
};

const selectorOf = (cls: string): string => `.${cls.replace(/[:/.]/g, (char) => `\\${char}`)}`;

describe('the pane around the tree', () => {
  test('exact classes', () => {
    assert({
      given: 'the filter row, the tree and a pane note',
      should: 'keep the filter on its own row and the note muted',
      actual: [filesFilterClass, filesTreeClass, filesNoteClass],
      expected: ['flex flex-none', 'flex flex-col gap-1', 'px-2 text-sm text-ink-muted'],
    });
  });

  test('every class resolves against the theme', async () => {
    const classes = [filesFilterClass, filesTreeClass, filesNoteClass]
      .flatMap((list) => list.split(' '))
      .filter((cls, index, all) => all.indexOf(cls) === index);
    const css = await compile(classes);
    assert({
      given: `the ${classes.length} classes the files pane emits`,
      should: 'each generate a rule from the token-locked theme',
      actual: classes.filter((cls) => !css.includes(selectorOf(cls))),
      expected: [],
    });
  });
});
