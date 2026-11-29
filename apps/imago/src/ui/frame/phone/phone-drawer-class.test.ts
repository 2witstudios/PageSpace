import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwind from '@tailwindcss/postcss';
import postcss from 'postcss';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { drawerAccountSummaryClass, drawerMenuClass } from '../avatar-menu/avatar-menu-class';
import { listBodyClass, listPaneClass } from '../list-pane/list-pane-class';
import { paneHeaderDrawerClass } from '../pane/pane-class';
import * as drawer from './phone-drawer-class';
import { phoneHeadAskClass, phoneHeadClass, phoneHeadControlClass, phoneHitControlClass } from './phone-head-class';
import { phoneDocBodyClass } from './phone-doc-class';
import { phoneMainClass, phoneShellClass } from './phone-shell-class';
import { phoneToolbarDockClass } from './phone-toolbar-dock';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '../../../app');
const appRoot = join(appDir, '..', '..');

/** The real globals.css compiled with exactly the given candidate classes. */
const compile = async (classes: readonly string[]): Promise<string> => {
  const source = `${readFileSync(join(appDir, 'globals.css'), 'utf8')}\n@source inline("${classes.join(' ')}");`;
  const result = await postcss([tailwind({ base: appRoot }) as postcss.AcceptedPlugin]).process(source, {
    from: join(appDir, 'globals.phone-drawer.css'),
  });
  return result.css;
};

/** A class's selector as Tailwind escapes it; variants only prefix it, so the base name is what is searched. */
const selectorOf = (cls: string): string => `.${cls.replace(/[:/.]/g, (char) => `\\${char}`)}`;

describe('phone drawer classes', () => {
  test('exact strings', () => {
    assert({
      given: 'the drawer, a selected, a quiet and a disabled row, a count and the 44px control of Open sidebar',
      should: 'size the drawer to min(328px, 85vw), fill the selected row with the spine’s active white, and count in the marker blue',
      actual: [
        drawer.phoneDrawerClass,
        drawer.phoneDrawerRowClass(true),
        drawer.phoneDrawerRowClass(false),
        drawer.phoneDrawerRowClass(false, false),
        drawer.phoneDrawerCountClass,
        phoneHitControlClass,
      ],
      expected: [
        'absolute inset-y-0 left-0 flex w-phone-drawer flex-col bg-background shadow-sheet outline-none phone-drawer-motion',
        'flex h-phone-row w-full items-center gap-3 rounded-lg border-0 px-3 text-left text-base no-underline hover:no-underline bg-spine-active font-semibold text-spine-on',
        'flex h-phone-row w-full items-center gap-3 rounded-lg border-0 px-3 text-left text-base no-underline hover:no-underline bg-transparent font-medium text-spine-quiet cursor-pointer hover:bg-spine-hover',
        'flex h-phone-row w-full items-center gap-3 rounded-lg border-0 px-3 text-left text-base no-underline hover:no-underline bg-transparent font-medium text-spine-quiet cursor-default opacity-60',
        'flex h-spine-count min-w-spine-count flex-none items-center justify-center rounded-round bg-spine-marker px-1 text-badge leading-none font-bold text-spine',
        'relative flex size-phone-hit flex-none cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent text-ink no-underline hover:bg-fill hover:no-underline',
      ],
    });
  });

  test('nothing in the footer is clipped at 320px', () => {
    assert({
      given: 'the drawer (272px wide on a 320px phone) and its footer menus',
      should: 'not clip what it holds, and cap a footer menu at the screen so the account\u2019s opens whole over the scrim',
      actual: [drawer.phoneDrawerClass.includes('overflow-hidden'), drawerMenuClass('left').includes('max-w-phone-menu'), drawerMenuClass('right').includes('max-w-phone-menu')],
      expected: [false, true, true],
    });
  });

  test('every class resolves against the theme', async () => {
    const classes = [
      ...Object.values(drawer).flatMap((value) => (typeof value === 'function' ? [value(true), value(false), value(false, false)] : [value])),
      drawerMenuClass('left'),
      drawerMenuClass('right'),
      phoneHitControlClass,
      drawerAccountSummaryClass(true),
      drawerAccountSummaryClass(false),
      listPaneClass('drawer'),
      listBodyClass,
      paneHeaderDrawerClass,
      phoneHeadClass,
      phoneHeadControlClass,
      phoneHeadAskClass,
      phoneDocBodyClass,
      phoneShellClass,
      phoneMainClass,
      phoneToolbarDockClass(true, false),
      phoneToolbarDockClass(false, false),
    ]
      .flatMap((list) => list.split(' '))
      .filter((cls, index, all) => cls !== '' && all.indexOf(cls) === index);
    const css = await compile(classes);
    assert({
      given: `the ${classes.length} classes the phone frame emits`,
      should: 'each generate a rule from the token-locked theme',
      actual: classes.filter((cls) => !css.includes(selectorOf(cls))),
      expected: [],
    });
  });
});
