import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwind from '@tailwindcss/postcss';
import postcss from 'postcss';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { taskSiblingsLinkClass, taskSiblingsRowClass } from './task-siblings-class';
import { taskGlanceRowClass, taskListLinkClass, taskListRowClass, taskRowLinkClass } from './tasks-pane-class';
import { paneRowClass, paneRowLinkClass } from '../../files/files-pane/pane-groups';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '../../../../app/(imago)');
const appRoot = join(appDir, '..', '..');

const compile = async (classes: readonly string[]): Promise<string> => {
  const source = `${readFileSync(join(appDir, 'globals.css'), 'utf8')}\n@source inline("${classes.join(' ')}");`;
  const result = await postcss([tailwind({ base: appRoot }) as postcss.AcceptedPlugin]).process(source, {
    from: join(appDir, 'globals.row-menu.css'),
  });
  return result.css;
};

const selectorOf = (cls: string): string => `.${cls.replace(/[:/.[\]=]/g, (char) => `\\${char}`)}`;

describe('row classes around the page menu (IMX-6.3)', () => {
  test('a sibling task row and its link', () => {
    assert({
      given: 'a sibling row at rest, the open one, and its link',
      should: 'hold the link and ⋯ in the row tone, the link filling the row in its ink',
      actual: [taskSiblingsRowClass(false), taskSiblingsRowClass(true), taskSiblingsLinkClass],
      expected: [
        'flex w-full cursor-pointer items-center gap-1 rounded-lg px-2 text-left text-sm no-underline transition-colors duration-120 ease-standard hover:no-underline text-ink-muted hover:bg-surface-overlay hover:text-ink',
        'flex w-full cursor-pointer items-center gap-1 rounded-lg px-2 text-left text-sm no-underline transition-colors duration-120 ease-standard hover:no-underline bg-accent-soft text-ink',
        'flex min-w-0 flex-1 items-center gap-2 self-stretch py-row-y text-inherit no-underline hover:no-underline',
      ],
    });
  });

  test('a favorite or recent and its link', () => {
    assert({
      given: 'a pane row at rest, the open one roomy, and its link',
      should: 'keep the 30px row (44px roomy) with its ⋯ beside the link',
      actual: [paneRowClass(false), paneRowClass(true, true), paneRowLinkClass],
      expected: [
        'flex items-center gap-1 rounded-md px-2 text-sm no-underline hover:no-underline h-pane-row text-ink hover:bg-fill',
        'flex items-center gap-1 rounded-md px-2 text-sm no-underline hover:no-underline h-phone-row bg-accent-soft font-medium text-accent-deep',
        'flex min-w-0 flex-1 items-center gap-2 self-stretch text-inherit no-underline hover:no-underline',
      ],
    });
  });

  test('every class resolves against the token-locked theme', async () => {
    const classes = [
      taskSiblingsRowClass(false),
      taskSiblingsRowClass(true),
      taskSiblingsLinkClass,
      paneRowClass(false),
      paneRowClass(true, true),
      paneRowLinkClass,
      taskListRowClass(false),
      taskListLinkClass,
      taskRowLinkClass,
      taskGlanceRowClass,
    ]
      .flatMap((list) => list.split(' '))
      .filter((cls, index, all) => cls !== '' && all.indexOf(cls) === index);
    const css = await compile(classes);
    assert({
      given: `the ${classes.length} classes the rows emit`,
      should: 'each generate a rule',
      actual: classes.filter((cls) => !css.includes(selectorOf(cls))),
      expected: [],
    });
  });
});
