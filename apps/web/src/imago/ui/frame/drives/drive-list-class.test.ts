import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwind from '@tailwindcss/postcss';
import postcss from 'postcss';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { driveBodyClass, driveChevronClass, driveMarkFillClass, driveMarkShapeClass, driveRowClass, driveToggleClass } from './drive-list-class';
import { chipClass, chipGroupClass, chipMoreClass } from './scope-switch-class';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '../../../../app/(imago)');

const compile = async (classes: readonly string[]): Promise<string> => {
  const source = `${readFileSync(join(appDir, 'globals.css'), 'utf8')}\n@source inline("${classes.join(' ')}");`;
  const result = await postcss([tailwind({ base: join(appDir, '..', '..') }) as postcss.AcceptedPlugin]).process(source, {
    from: join(appDir, 'globals.drive-list.css'),
  });
  return result.css;
};

const selectorOf = (cls: string): string => `.${cls.replace(/[:/.[\]=]/g, (char) => `\\${char}`)}`;

describe('drive list classes (IMX-6.2)', () => {
  test('exact strings', () => {
    assert({
      given: 'the drive row, its control and its mark',
      should: 'keep the reviewed class lists',
      actual: [driveRowClass(false), driveRowClass(true), driveToggleClass, driveMarkShapeClass, driveMarkFillClass],
      expected: [
        'flex h-pane-row items-center gap-1 rounded-md pr-1 hover:bg-fill',
        'flex h-phone-row items-center gap-1 rounded-md pr-1 hover:bg-fill',
        'flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent px-2 text-sm text-ink',
        'flex size-5 flex-none items-center justify-center rounded-md text-2xs font-bold',
        'bg-fill text-ink-muted',
      ],
    });
  });

  test('every class resolves against the token-locked theme', async () => {
    const classes = [driveRowClass(false), driveRowClass(true), driveToggleClass, driveChevronClass(true), driveChevronClass(false), driveBodyClass, driveMarkShapeClass, driveMarkFillClass, chipGroupClass, chipClass, chipMoreClass]
      .flatMap((list) => list.split(' '))
      .filter((cls, index, all) => all.indexOf(cls) === index);
    const css = await compile(classes);
    assert({
      given: 'the drive list classes',
      should: 'each generate a rule',
      actual: classes.filter((cls) => !css.includes(selectorOf(cls))),
      expected: [],
    });
  });
});
