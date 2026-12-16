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

  test("the app's ice-blue ground in light", () => {
    const root = declsOf(':root');
    assert({
      given: 'the ground, the raised layer and the ink',
      should: "be desktop's cool surface, white and desktop's cool near-black in light, keeping the warm darks",
      actual: [root['--phone-ground'], root['--phone-raised'], root['--phone-ink']],
      expected: [
        'light-dark(oklch(0.98 0.003 230), oklch(0.185 0.004 75))',
        'light-dark(oklch(1 0 0), oklch(0.235 0.005 75))',
        'light-dark(oklch(0.15 0.01 220), oklch(0.96 0.004 85))',
      ],
    });
  });

  test('no light colour is warm', () => {
    const root = declsOf(':root');
    /** The chroma and hue of a light-dark() pair's light oklch(L C H [/ A]). */
    const lightChromaHue = (value: string): readonly [number, number] => {
      const match = /^light-dark\(oklch\([\d.]+ ([\d.]+) ([\d.]+)/.exec(value);
      return match ? [Number(match[1]), Number(match[2])] : [Number.NaN, Number.NaN];
    };
    assert({
      given: 'the light value of every phone :root colour',
      should: "be neutral or the app's cool blue (hue 200 to 260)",
      actual: Object.entries(root)
        .filter(([name]) => name !== '--phone-lift' && name !== '--phone-float')
        .filter(([, value]) => {
          const [chroma, hue] = lightChromaHue(value);
          return !(chroma === 0 || (hue >= 200 && hue <= 260));
        })
        .map(([name]) => name),
      expected: [],
    });
  });

  test('raised, sunken and overlay stay apart', () => {
    const root = declsOf(':root');
    /** The lightness of a light-dark() pair's light oklch(). */
    const lightL = (value: string): number => Number(/^light-dark\(oklch\(([\d.]+)/.exec(value)?.[1]);
    const [raised, sunken, overlay] = [root['--phone-raised'], root['--phone-sunken'], root['--phone-overlay']].map(lightL);
    assert({
      given: 'the light lightness of the raised, sunken and overlay layers',
      should: 'step down by at least 0.03 each, raised the lightest',
      // Rounded to the token's own precision, so 0.955 - 0.925 reads as the 0.03 it is.
      actual: [raised - sunken, sunken - overlay].every((step) => Number(step.toFixed(3)) >= 0.03),
      expected: true,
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
