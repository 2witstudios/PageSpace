import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwind from '@tailwindcss/postcss';
import postcss, { type Root } from 'postcss';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { listPaneClass } from '../list-pane/list-pane-class';
import { floatingSheetClass, paneClass } from '../pane/pane-class';
import {
  columnClass,
  columnsRowClass,
  railClass,
  shellClass,
  stageSheetClass,
} from './shell-class';

describe('shell frame classes', () => {
  test('the frame', () => {
    assert({
      given: 'the shell',
      should: 'fill the viewport as one row on the spine’s blue that never scrolls',
      actual: shellClass,
      expected: 'flex h-dvh w-full overflow-hidden bg-spine',
    });
  });

  test('the stage sheet', () => {
    assert({
      given: 'the stage sheet and the columns row inside it',
      should: 'round the recessed stage, place the guardrail lip over it, and stack the tab bar over the columns',
      actual: [stageSheetClass, columnsRowClass],
      expected: [
        'stage-guardrail-lip relative isolate mt-2 flex min-w-0 flex-1 flex-col overflow-hidden rounded-tl-stage bg-shell-well',
        'relative flex min-h-0 flex-1',
      ],
    });
  });

  test('responsive overlay shadows', () => {
    assert({
      given: 'the raised pane shared by tablet Imago and the narrow left sheet',
      should: 'keep their own elevation above the stage',
      actual: paneClass(true).split(' ').filter((name) => name === 'shadow-sheet' || name === 'z-popover'),
      expected: ['z-popover', 'shadow-sheet'],
    });
  });

  test('the rail', () => {
    assert({
      given: 'the rail slot',
      should: 'be the one 72px spine-blue column, lifted above the panes',
      actual: railClass,
      expected:
        'relative z-rail flex h-full w-rail-width flex-none flex-col items-center gap-rail-gap bg-spine py-rail-y text-spine-ink',
    });
  });

  test('a column', () => {
    assert({
      given: 'the object and chat columns inside their panes',
      should: 'stack the header over a body that scrolls on its own',
      actual: columnClass,
      expected: 'flex h-full w-full min-w-0 flex-col',
    });
  });
});

const appDir = join(dirname(fileURLToPath(import.meta.url)), '../../../app');

/** The real globals.css compiled with exactly the given candidate classes. */
const compile = async (classes: readonly string[]): Promise<Root> => {
  const source = `${readFileSync(join(appDir, 'globals.css'), 'utf8')}\n@source inline("${classes.join(' ')}");`;
  const result = await postcss([tailwind({ base: join(appDir, '..', '..') }) as postcss.AcceptedPlugin]).process(
    source,
    { from: join(appDir, 'globals.stacking.css') },
  );
  return postcss.parse(result.css);
};

/** The declarations each class compiles to, by property. */
const declarations = (css: Root, classList: string): Map<string, string> => {
  const found = new Map<string, string>();
  const names = new Set(classList.split(' ').map((cls) => `.${cls}`));
  css.walkRules((rule) => {
    if (!names.has(rule.selector)) return;
    for (const child of rule.nodes) {
      if (child.type === 'decl') found.set(child.prop, child.value);
    }
  });
  return found;
};

/** A theme token's value, from the compiled :root block. */
const token = (css: Root, name: string): string | undefined => {
  let value: string | undefined;
  css.walkDecls(name, (decl) => {
    value ??= decl.value;
  });
  return value;
};

describe('the rail above the panes', () => {
  // The list pane is glass (a backdrop-filter), so it is a stacking context
  // painted after the rail. Without a z-index of its own the rail paints
  // under it, and so do its tooltips and the drive and account menus.
  test('the rail is its own positioned layer over the panes', async () => {
    const list = listPaneClass('list');
    const pane = paneClass(false);
    const css = await compile([...railClass.split(' '), ...list.split(' '), ...pane.split(' ')]);
    const rail = declarations(css, railClass);
    const zIndex = rail.get('z-index') ?? '';
    const zToken = /^var\((--[\w-]+)\)$/.exec(zIndex)?.[1];
    const panes = [declarations(css, list), declarations(css, pane)];

    assert({
      given: 'the opaque spine beside a glass list pane',
      should: 'position the rail with a named z-index token above 0, without glass, while the panes stay unlayered',
      actual: [
        rail.has('backdrop-filter'),
        rail.get('position'),
        zToken,
        Number(zToken === undefined ? Number.NaN : token(css, zToken)) > 0,
        panes.map((decls) => decls.has('z-index')),
      ],
      expected: [false, 'relative', '--z-index-rail', true, [false, false]],
    });
  });

  // A pane's own layers (the floating chat composer is z-10, its scroll button
  // z-20) would otherwise compete with the rail in the root stacking context
  // and, coming later in the DOM, paint over the rail's avatar and More menus:
  // the account menu opened, hidden under the composer's fade, on desktop.
  test('the stage sheet is its own stacking context, so nothing in a pane outranks the rail', async () => {
    const css = await compile(stageSheetClass.split(' '));
    const sheet = declarations(css, stageSheetClass);

    assert({
      given: 'the stage sheet holding every pane beside the rail',
      should: 'isolate its children so their z-indexes stay inside it, while the sheet itself takes no z-index',
      actual: [sheet.get('isolation'), sheet.has('z-index')],
      expected: ['isolate', false],
    });
  });
});

describe('shell classes against the theme', () => {
  test('every class resolves', async () => {
    const classes = [shellClass, stageSheetClass, columnsRowClass, paneClass(true), paneClass(false, 'open'), floatingSheetClass]
      .flatMap((list) => list.split(' '))
      .filter((cls, index, all) => all.indexOf(cls) === index);
    const css = await compile(classes);
    const selectors = new Set<string>();
    css.walkRules((rule) => {
      selectors.add(rule.selector);
    });

    assert({
      given: `the ${classes.length} classes the frame, the stage sheet and the panes emit`,
      should: 'each generate a rule from the token-locked theme',
      actual: classes.filter((cls) => !selectors.has(`.${cls.replace(/[:/.]/g, (char) => `\\${char}`)}`)),
      expected: [],
    });
  });
});

describe('the frame’s safe areas above a phone', () => {
  test('the frame clears the status bar and home indicator on every tier', async () => {
    const { shellFrameClass } = await import('./shell-class');
    const { phoneShellClass } = await import('../phone/phone-shell-class');
    assert({
      given: 'the frame above a phone, and the phone frame',
      should: 'pad the wide frame by the safe areas, and leave the phone to its own phone-safe-* utilities so nothing pads twice',
      actual: [shellFrameClass.split(' ').includes('frame-safe-area'), shellFrameClass.startsWith(shellClass), phoneShellClass.includes('frame-safe-area')],
      expected: [true, true, false],
    });
  });

  test('the frame-safe-area utility', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const css = readFileSync(join(__dirname, '../../../app/theme/v3.css'), 'utf8');
    const start = css.indexOf('@utility frame-safe-area');
    const utility = start === -1 ? '' : css.slice(start, css.indexOf('\n}\n', start));
    const inset = (side: string) => new RegExp(`padding-${side}:\\s*env\\(safe-area-inset-${side}, 0px\\)`).test(utility);
    assert({
      given: 'the frame-safe-area utility',
      should: 'pad each side by its safe-area inset (zero where nothing covers the page), and drop the bottom one while the keyboard covers the home indicator',
      actual: [inset('top'), inset('right'), inset('bottom'), inset('left'), /&:where\(\[data-keyboard\]\)\s*\{\s*padding-bottom:\s*0/.test(utility)],
      expected: [true, true, true, true, true],
    });
  });
});
