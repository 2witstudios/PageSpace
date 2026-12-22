import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwind from '@tailwindcss/postcss';
import postcss from 'postcss';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { chatNoticeClass, chatPaneClass } from './chat-pane/chat-pane-class';
import {
  agentTileClass,
  pickerFooterClass,
  pickerGroupLabelClass,
  pickerHeadClass,
  pickerPopoverClass,
  pickerRowClass,
  pickerTriggerClass,
} from './agent-picker/agent-picker-class';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '../../../app/(imago)');
const appRoot = join(appDir, '..', '..');

/** The real globals.css compiled with exactly the given candidate classes. */
const compile = async (classes: readonly string[]): Promise<string> => {
  const source = `${readFileSync(join(appDir, 'globals.css'), 'utf8')}\n@source inline("${classes.join(' ')}");`;
  const result = await postcss([tailwind({ base: appRoot }) as postcss.AcceptedPlugin]).process(source, {
    from: join(appDir, 'globals.chat.css'),
  });
  return result.css;
};

/** A class's selector as Tailwind escapes it; variants only prefix it, so the base name is what is searched. */
const selectorOf = (cls: string): string => `.${cls.replace(/[:/.]/g, (char) => `\\${char}`)}`;

describe('chat pane classes', () => {
  test('exact strings', () => {
    assert({
      given: 'the chat at each shell placement plus its shared thread classes',
      should: 'use the floating surface on the ground, blend into the well when docked, and keep a distinct overlay',
      actual: [
        chatPaneClass('roomy', 'ground'),
        chatPaneClass('dense', 'docked'),
        chatPaneClass('dense', 'overlay'),
        chatPaneClass('dense'),
        chatNoticeClass,
      ],
      expected: [
        'flex h-full w-full min-w-0 flex-col phone:phone-safe-bottom bg-transparent',
        'flex h-full w-full min-w-0 flex-col phone:phone-safe-bottom bg-shell-well chat-well',
        'flex h-full w-full min-w-0 flex-col phone:phone-safe-bottom bg-background',
        'flex h-full w-full min-w-0 flex-col phone:phone-safe-bottom border-l border-hairline bg-background',
        'text-sm text-warn',
      ],
    });
  });
});

const moduleClasses = [
  chatPaneClass('roomy'),
  chatPaneClass('dense'),
  chatNoticeClass,
  pickerTriggerClass,
  ...([true, false] as const).flatMap((imago) => (['head', 'row'] as const).map((size) => agentTileClass(imago, size))),
  pickerPopoverClass,
  pickerHeadClass,
  pickerGroupLabelClass,
  ...([true, false] as const).flatMap((checked) => ([true, false] as const).map((disabled) => pickerRowClass(checked, disabled))),
  pickerFooterClass,
]
  .flatMap((list) => list.split(' '))
  .filter((cls, index, all) => all.indexOf(cls) === index);

describe('chat class modules against the theme', () => {
  test('every class resolves', async () => {
    const css = await compile(moduleClasses);
    assert({
      given: `the ${moduleClasses.length} classes the chat modules emit`,
      should: 'each generate a rule from the token-locked theme',
      actual: moduleClasses.filter((cls) => !css.includes(selectorOf(cls))),
      expected: [],
    });
  });

  test('the composer radius and thread width', async () => {
    const css = await compile(['rounded-composer', 'max-w-thread']);
    assert({
      given: 'the composer card and the roomy thread column',
      should: 'round at the 16px composer token and cap at the 56rem thread token',
      actual: [
        /--radius-composer: 16px/.test(css) && /\.rounded-composer \{\s*border-radius: var\(--radius-composer\)/.test(css),
        /--container-thread: 56rem/.test(css) && /\.max-w-thread \{\s*max-width: var\(--container-thread\)/.test(css),
      ],
      expected: [true, true],
    });
  });
});
