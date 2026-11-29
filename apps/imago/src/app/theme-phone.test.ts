import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';

const appDir = dirname(fileURLToPath(import.meta.url));
const sheet = postcss.parse(readFileSync(join(appDir, 'theme/phone.css'), 'utf8'));

/** The custom properties one rule (by exact selector) declares. */
const declsOf = (selector: string): Record<string, string> => {
  const decls: Record<string, string> = {};
  sheet.walkRules((rule) => {
    if (rule.selector.replace(/\s+/g, ' ') !== selector) return;
    rule.walkDecls(/^--/, (decl) => {
      decls[decl.prop] = decl.value.replace(/\s+/g, ' ');
    });
  });
  return decls;
};

describe('the phone palette', () => {
  test('every phone colour has a dark value', () => {
    const root = declsOf(':root');
    assert({
      given: 'the phone :root colours (the two lifts are shadows built from them)',
      should: 'all use light-dark()',
      actual: Object.entries(root)
        .filter(([name, value]) => !value.startsWith('light-dark(') && name !== '--phone-lift' && name !== '--phone-float')
        .map(([name]) => name),
      expected: [],
    });
  });

  test('a warm ground, a white raised layer', () => {
    const root = declsOf(':root');
    assert({
      given: 'the ground, the raised layer and the ink',
      should: 'be a warm stone, white and a warm near-black in light, with warm darks',
      actual: [root['--phone-ground'], root['--phone-raised'], root['--phone-ink']],
      expected: [
        'light-dark(oklch(0.968 0.006 85), oklch(0.185 0.004 75))',
        'light-dark(oklch(1 0 0), oklch(0.235 0.005 75))',
        'light-dark(oklch(0.2 0.006 80), oklch(0.96 0.004 85))',
      ],
    });
  });

  test('only the phone frame takes it', () => {
    const frame = declsOf("[data-tier='phone']");
    const retained = declsOf("[data-tier='phone'] .retained-ui, [data-tier='phone'] .retained-ui.dark");
    assert({
      given: "imago's and the retained surfaces' shared names inside the phone frame",
      should: 'point the ground, the raised layer and the ink at the phone palette, leaving the accent alone',
      actual: {
        imago: [frame['--background'], frame['--surface-raised'], frame['--text'], frame['--hairline'], frame['--accent']],
        retained: [retained['--background'], retained['--card'], retained['--foreground'], retained['--primary']],
      },
      expected: {
        imago: ['var(--phone-ground)', 'var(--phone-raised)', 'var(--phone-ink)', 'var(--phone-hairline)', undefined],
        retained: ['var(--phone-ground)', 'var(--phone-raised)', 'var(--phone-ink)', undefined],
      },
    });
  });
});
