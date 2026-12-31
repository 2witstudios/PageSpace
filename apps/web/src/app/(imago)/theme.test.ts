import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwind from '@tailwindcss/postcss';
import postcss, { type AtRule, type Node, type Root, type Rule } from 'postcss';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';

const appDir = dirname(fileURLToPath(import.meta.url));
const appRoot = join(appDir, '..', '..');
const stylesheet = join(appDir, 'globals.css');
const themeFiles = [
  stylesheet,
  join(appDir, 'theme/reset.css'),
  join(appDir, 'theme/frame.css'),
  join(appDir, 'theme/components.css'),
  join(appDir, 'theme/v3.css'),
  join(appDir, 'theme/phone.css'),
];
const tailwindTheme = join(
  dirname(createRequire(import.meta.url).resolve('tailwindcss')),
  '..',
  'theme.css',
);

let compiles = 0;

/**
 * Compiles the real globals.css with exactly the given candidate classes.
 * @tailwindcss/postcss caches one compiler per input path, so each call gets
 * its own (unwritten) path beside globals.css: its imports and `@source`
 * globs still resolve from this directory.
 */
const compile = async (classes: string[]): Promise<Root> => {
  compiles += 1;
  const source = `${readFileSync(stylesheet, 'utf8')}\n@source inline("${classes.join(' ')}");`;
  // `base` is the app root, as in `next build`, so source detection scans the
  // same files the real build does.
  const result = await postcss([
    tailwind({ base: appRoot }) as postcss.AcceptedPlugin,
  ]).process(source, { from: join(appDir, `globals.compile-${compiles}.css`) });
  return postcss.parse(result.css);
};

/** Every token a file declares inside `@theme` / `@theme inline`, resets excluded. */
const themeTokens = (file: string): Map<string, string> => {
  const tokens = new Map<string, string>();
  postcss.parse(readFileSync(file, 'utf8')).walkAtRules('theme', (block) => {
    block.walkDecls(/^--/, (decl) => {
      if (decl.value !== 'initial') tokens.set(decl.prop, decl.value);
    });
  });
  return tokens;
};

const imagoTokens = new Map(themeFiles.flatMap((file) => [...themeTokens(file)]));

/** Tailwind's own default token names (`--default-*` are not utility namespaces). */
const defaultTokenNames = [...themeTokens(tailwindTheme).keys()].filter(
  (name) => !name.startsWith('--default-'),
);

/**
 * Default names imago deliberately keeps for its own scale: the type steps,
 * the radius ladder, the four weights, two leadings, three trackings and the
 * mono stack. Adding a name here is the only way a default name comes back.
 */
const ADOPTED_DEFAULT_NAMES = [
  '--font-mono',
  '--font-weight-bold',
  '--font-weight-medium',
  '--font-weight-normal',
  '--font-weight-semibold',
  '--leading-normal',
  '--leading-tight',
  '--radius-lg',
  '--radius-md',
  '--radius-sm',
  '--radius-xl',
  '--text-2xl',
  '--text-3xl',
  '--text-base',
  '--text-lg',
  '--text-sm',
  '--text-xl',
  '--text-xs',
  '--tracking-tight',
  '--tracking-tighter',
  '--tracking-wide',
];

/**
 * Every numbered name imago may declare: the 4px spacing steps, the three
 * elevations and the shadows that map them, the type steps around the base,
 * and the prose headings. Any other name whose last segment carries a digit
 * (`--spacing-7`, `--radius-2xl`, `--color-accent-500`) fails the lock.
 */
const NUMBERED_SCALE = [
  '--elevation-1',
  '--elevation-2',
  '--elevation-3',
  '--shadow-1',
  '--shadow-2',
  '--shadow-3',
  '--spacing-0',
  '--spacing-1',
  '--spacing-10',
  '--spacing-12',
  '--spacing-16',
  '--spacing-2',
  '--spacing-3',
  '--spacing-4',
  '--spacing-5',
  '--spacing-6',
  '--spacing-8',
  '--spacing-prose-h1',
  '--spacing-prose-h2',
  '--text-2xl',
  '--text-2xs',
  '--text-3xl',
  '--text-prose-h1',
  '--text-prose-h2',
];

/** Every custom property the stylesheets declare on `:root`. */
const rootPropertyNames = (): string[] => {
  const names = new Set<string>();
  for (const file of themeFiles) {
    postcss.parse(readFileSync(file, 'utf8')).walkRules(':root', (rule) =>
      rule.walkDecls(/^--/, (decl) => {
        names.add(decl.prop);
      }),
    );
  }
  return [...names];
};

/** The utility a default token would generate, if its namespace were live. */
const utilityFor = (name: string): string | undefined => {
  const prefixes: [RegExp, (rest: string) => string][] = [
    [/^--color-(.+)$/, (rest) => `bg-${rest}`],
    [/^--breakpoint-(.+)$/, (rest) => `${rest}:flex`],
    [/^--container-(.+)$/, (rest) => `max-w-${rest}`],
    [/^--max-width-(.+)$/, (rest) => `max-w-${rest}`],
    [/^--font-weight-(.+)$/, (rest) => `font-${rest}`],
    [/^--font-(.+)$/, (rest) => `font-${rest}`],
    [/^--tracking-(.+)$/, (rest) => `tracking-${rest}`],
    [/^--leading-(.+)$/, (rest) => `leading-${rest}`],
    [/^--radius-(.+)$/, (rest) => `rounded-${rest}`],
    [/^--inset-shadow-(.+)$/, (rest) => `inset-shadow-${rest}`],
    [/^--drop-shadow-(.+)$/, (rest) => `drop-shadow-${rest}`],
    [/^--text-shadow-(.+)$/, (rest) => `text-shadow-${rest}`],
    [/^--shadow-(.+)$/, (rest) => `shadow-${rest}`],
    [/^--text-([a-z0-9]+)$/, (rest) => `text-${rest}`],
    [/^--blur-(.+)$/, (rest) => `blur-${rest}`],
    [/^--ease-(.+)$/, (rest) => `ease-${rest}`],
    [/^--animate-(.+)$/, (rest) => `animate-${rest}`],
    [/^--perspective-(.+)$/, (rest) => `perspective-${rest}`],
    [/^--aspect-(.+)$/, (rest) => `aspect-${rest}`],
  ];
  for (const [pattern, toUtility] of prefixes) {
    const match = name.match(pattern);
    if (match) return toUtility(match[1]);
  }
  return undefined;
};

/** Class selectors present in compiled CSS, unescaped (`sm\:flex` → `sm:flex`). */
const emittedClasses = (css: Root): Set<string> => {
  const classes = new Set<string>();
  css.walkRules((rule) => {
    for (const match of rule.selector.matchAll(/\.((?:\\.|[\w-])+)/g)) {
      classes.add(match[1].replace(/\\/g, ''));
    }
  });
  return classes;
};

const declsOf = (css: Root, selector: string): Record<string, string> => {
  const decls: Record<string, string> = {};
  css.walkRules((rule: Rule) => {
    if (rule.selector.replace(/"/g, "'") !== selector) return;
    rule.walkDecls((decl) => {
      decls[decl.prop] = `${decl.value}${decl.important ? ' !important' : ''}`;
    });
  });
  return decls;
};

describe('imago Tailwind theme (token lock)', () => {
  test('a numbered or default token name reappearing', () => {
    assert({
      given: 'every token the imago stylesheets declare',
      should:
        'share no name with the Tailwind default theme beyond the adopted scale',
      actual: [...imagoTokens.keys()]
        .filter((name) => defaultTokenNames.includes(name))
        .sort(),
      expected: ADOPTED_DEFAULT_NAMES,
    });
  });

  test('a numbered token name outside the scale', () => {
    const declared = new Set([...imagoTokens.keys(), ...rootPropertyNames()]);

    assert({
      given: 'every theme token and :root custom property imago declares',
      should:
        'carry a digit in its last segment only when it is on the numbered scale',
      actual: [...declared].filter((name) => /\d[^-]*$/.test(name)).sort(),
      expected: NUMBERED_SCALE,
    });
  });

  test('default-theme utilities after the reset', async () => {
    const candidates = defaultTokenNames
      .filter((name) => !ADOPTED_DEFAULT_NAMES.includes(name))
      .map(utilityFor)
      .filter((utility): utility is string => utility !== undefined);
    const samples = ['p-7', 'w-13', 'gap-2.5', 'rounded', 'shadow', 'blur'];
    const emitted = emittedClasses(await compile([...candidates, ...samples]));

    assert({
      given: `${candidates.length} default-theme utilities imago does not define`,
      should: 'emit no rule for any of them',
      actual: [...candidates, ...samples].filter((utility) =>
        emitted.has(utility),
      ),
      expected: [],
    });
  });

  test('class strings in test files', async () => {
    const emitted = emittedClasses(await compile([]));

    assert({
      given:
        'the lint probes in eslint-config.test.ts (an arbitrary value, a dark: variant, a scheme utility)',
      should: 'never reach the stylesheet',
      actual: ['w-[10px]', '[mask-type:luminance]', 'dark:bg-surface', 'scheme-dark'].filter(
        (utility) => emitted.has(utility),
      ),
      expected: [],
    });
  });

  test('token utilities', async () => {
    const css = await compile([
      'bg-surface',
      'p-4',
      'text-ink-muted',
      'shadow-2',
      'rounded-composer',
      'w-rail-width',
    ]);

    assert({
      given: 'utilities named after imago tokens',
      should: 'resolve through var() so a theme switch needs no class change',
      actual: [
        declsOf(css, '.bg-surface')['background-color'],
        declsOf(css, '.p-4').padding,
        declsOf(css, '.text-ink-muted').color,
        declsOf(css, '.shadow-2')['--tw-shadow'],
        declsOf(css, '.rounded-composer')['border-radius'],
        declsOf(css, '.w-rail-width').width,
      ],
      expected: [
        'var(--surface)',
        'var(--spacing-4)',
        'var(--text-muted)',
        'var(--elevation-2)',
        'var(--radius-composer)',
        'var(--spacing-rail-width)',
      ],
    });
  });
});

describe('imago design tokens', () => {
  test('shell elevation utilities', async () => {
    const css = await compile([
      'stage-guardrail-lip', 'floating-sheet', 'bg-shell-well', 'bg-center-sheet',
      'z-center-sheet', 'shadow-sheet',
    ]);
    const lip = declsOf(css, '&::after');
    assert({
      given: 'the guardrail, center sheet, and overlay utilities compiled by Tailwind',
      should: 'cast the two elevation shadows, leave the stage lip transparent to input, and preserve overlay elevation',
      actual: {
        surfaces: ['shell-well', 'center-sheet'].map((name) => declsOf(css, `.bg-${name}`)['background-color']),
        topGutter: declsOf(css, '.floating-sheet')['margin-top'],
        sheetLayer: declsOf(css, '.z-center-sheet')['z-index'],
        lipLayer: lip['z-index'],
        lipInput: lip['pointer-events'],
        lipShadow: lip['box-shadow']?.replace(/\s+/g, ' '),
        floatingShadow: declsOf(css, '.floating-sheet')['box-shadow']?.replace(/\s+/g, ' '),
        overlayShadow: imagoTokens.get('--shadow-sheet'),
      },
      expected: {
        surfaces: ['var(--shell-well)', 'var(--center-sheet)'],
        topGutter: 'var(--spacing-sheet-gutter)',
        sheetLayer: 'var(--z-index-center-sheet)',
        lipLayer: 'var(--z-index-guardrail-lip)',
        lipInput: 'none',
        lipShadow: 'inset 7px 6px 14px -7px var(--guardrail-shadow-far), inset 2px 2px 5px -2px var(--guardrail-shadow-near)',
        floatingShadow: [
          '0 0 0 1px var(--sheet-edge)',
          'inset 0 1px 0 var(--sheet-rim)',
          '0 2px 6px -1px var(--sheet-shadow-near)',
          '0 10px 26px -6px var(--sheet-shadow-mid)',
          '0 22px 48px -12px var(--sheet-shadow-far)',
          '-10px 0 22px -10px var(--sheet-shadow-mid)',
          '10px 0 22px -10px var(--sheet-shadow-mid)',
        ].join(', '),
        overlayShadow: '-8px 0 32px rgb(0 0 0 / 0.18)',
      },
    });
  });

  const root = (() => {
    const decls: Record<string, string> = {};
    postcss
      .parse(readFileSync(stylesheet, 'utf8'))
      .walkRules(':root', (rule) =>
        rule.walkDecls(/^--/, (decl) => {
          decls[decl.prop] = decl.value.replace(/\s+/g, ' ');
        }),
      );
    return decls;
  })();

  test('color tokens', () => {
    assert({
      given: 'the :root custom properties',
      should: 'write every color once as a light-dark() pair',
      actual: Object.entries(root)
        .filter(([, value]) => !value.includes('light-dark('))
        .map(([name]) => name),
      expected: ['--focus-ring'],
    });

    assert({
      given: 'the neutrals and the accent',
      should: "use PageSpace's ramp and its blue --primary",
      actual: [root['--background'], root['--surface'], root['--accent']],
      expected: [
        'light-dark(oklch(0.995 0.002 240), oklch(0.17 0 0))',
        'light-dark(oklch(0.98 0.003 230), oklch(0.2 0 0))',
        'light-dark(oklch(0.5 0.16 235), oklch(0.62 0.16 235))',
      ],
    });

    assert({
      given: 'the glass materials and the hairline',
      should: 'define each as a light-dark() token',
      actual: [
        '--glass-pane',
        '--glass-object',
        '--glass-raised',
        '--glass-sheen',
        '--hairline',
      ].filter((name) => !root[name]?.startsWith('light-dark(')),
      expected: [],
    });
  });

  test('shape, type, frame and motion tokens', () => {
    const pick = (names: string[]) =>
      names.map((name) => [name, imagoTokens.get(name)]);

    assert({
      given: 'the radius ladder',
      should: 'be 6 / 8 / 10 / 14 with only the composer rounder at 16',
      actual: pick([
        '--radius-sm',
        '--radius-md',
        '--radius-lg',
        '--radius-xl',
        '--radius-composer',
      ]),
      expected: [
        ['--radius-sm', '6px'],
        ['--radius-md', '8px'],
        ['--radius-lg', '10px'],
        ['--radius-xl', '14px'],
        ['--radius-composer', '16px'],
      ],
    });

    assert({
      given: 'the type scale',
      should: 'set 14px body type and exactly four weights',
      actual: [
        imagoTokens.get('--text-base'),
        [...imagoTokens.keys()].filter((name) =>
          name.startsWith('--font-weight-'),
        ),
        pick(['--font-weight-normal', '--font-weight-bold']),
      ],
      expected: [
        '0.875rem',
        [
          '--font-weight-normal',
          '--font-weight-medium',
          '--font-weight-semibold',
          '--font-weight-bold',
        ],
        [
          ['--font-weight-normal', '400'],
          ['--font-weight-bold', '700'],
        ],
      ],
    });

    assert({
      given: 'the frame spacing',
      should: 'name the rail, pane header, list, tree and chat widths',
      actual: pick([
        '--spacing-rail-width',
        '--spacing-pane-header',
        '--spacing-list-pane',
        '--spacing-tree-pane',
        '--spacing-chat-pane',
      ]),
      expected: [
        ['--spacing-rail-width', '72px'],
        ['--spacing-pane-header', '48px'],
        ['--spacing-list-pane', '300px'],
        ['--spacing-tree-pane', '260px'],
        ['--spacing-chat-pane', '360px'],
      ],
    });
  });

  test('pane motion', async () => {
    const css = await compile(['pane-motion']);

    assert({
      given: 'the pane-motion utility',
      should: 'move width over 320ms on --ease-pane',
      actual: [imagoTokens.get('--ease-pane'), declsOf(css, '.pane-motion')],
      expected: [
        'cubic-bezier(0.2, 0.8, 0.3, 1)',
        {
          'transition-property': 'width',
          'transition-duration': '320ms',
          'transition-timing-function': 'var(--ease-pane)',
        },
      ],
    });
  });
});

describe('Imago desktop frame', () => {
  test('the rail keeps its disclosure controls clickable', async () => {
    const css = await compile([]);

    assert({
      given: 'the desktop app makes the Sections rail draggable',
      should: 'leave the Account and More menu triggers clickable',
      actual: declsOf(css, "[data-desktop-frame] [data-slot='rail'] summary")['-webkit-app-region'],
      expected: 'no-drag',
    });
  });

  test('no native drag regions where the page moves the window', async () => {
    const css = await compile([]);
    const found: [string, string][] = [];
    css.walkRules((rule) => {
      if (!rule.selector.includes('[data-page-moves-window]')) return;
      rule.walkDecls('-webkit-app-region', (decl) => {
        found.push([rule.selector.replace(/\s+/g, ' ').replaceAll('"', "'"), decl.value]);
      });
    });

    assert({
      given: 'a macOS that refuses window drags, whose drag regions also swallow the press',
      should: 'turn every region off, outweighing the installed shell’s [frame]:not([phone]) [drag] rule',
      actual: found,
      expected: [
        [
          "[data-desktop-frame][data-page-moves-window]:not([data-tier='phone']) :is([data-desktop-drag], [data-desktop-mac-drag])",
          'no-drag',
        ],
      ],
    });
  });

  test('controls scrolled out of a pane do not block the tab bar', async () => {
    const css = await compile([]);
    const regions: string[] = [];
    const selectors: string[] = [];
    css.walkRules((rule) => {
      if (!rule.selector.includes('[data-columns]')) return;
      rule.walkDecls('-webkit-app-region', (decl) => {
        regions.push(decl.value);
        selectors.push(rule.selector.replace(/\s+/g, ' ').replaceAll('"', "'"));
      });
    });

    assert({
      given: 'the desktop app exempts every control from dragging, even one a scroll box clips',
      should: 'drop that exemption inside the panes, with the one value Chromium accepts',
      actual: [regions, selectors],
      expected: [
        ['initial'],
        [
          "[data-desktop-frame] [data-columns] :is(a, button, input, select, textarea, [role='button'], [role='listbox'], [role='tab'], [role='tab'] *)",
        ],
      ],
    });
  });
});

describe('imago theme selection and motion', () => {
  test('color-scheme per theme', async () => {
    const css = await compile([]);

    assert({
      given: '<html data-theme> rendered from the classic theme cookie',
      should:
        'select color-scheme in CSS alone, defaulting to system as classic does',
      actual: [
        declsOf(css, ':root')['color-scheme'],
        declsOf(css, ":root[data-theme='system']")['color-scheme'],
        declsOf(css, ":root[data-theme='light']")['color-scheme'],
        declsOf(css, ":root[data-theme='dark']")['color-scheme'],
      ],
      expected: ['light dark', 'light dark', 'light', 'dark'],
    });
  });

  test('prefers-reduced-motion', async () => {
    const css = await compile(['pane-motion']);
    const reduced: Record<string, string> = {};
    css.walkAtRules('media', (media: AtRule) => {
      if (!/prefers-reduced-motion:\s*reduce/.test(media.params)) return;
      media.walkRules((rule) => {
        if (!rule.selector.split(',').map((s) => s.trim()).includes('*'))
          return;
        rule.walkDecls((decl) => {
          reduced[decl.prop] = `${decl.value}${decl.important ? ' !important' : ''}`;
        });
      });
    });

    assert({
      given: 'a viewer who prefers reduced motion',
      should:
        'cut every duration to 0.01ms and every delay to zero, so motion is gone but end events still fire',
      actual: reduced,
      expected: {
        'animation-duration': '0.01ms !important',
        'animation-delay': '0s !important',
        'animation-iteration-count': '1 !important',
        'transition-duration': '0.01ms !important',
        'transition-delay': '0s !important',
        'scroll-behavior': 'auto !important',
      },
    });

    // A 0s transition never starts, so transitionend never fires; the shell's
    // panes keep a closing pane's children until that event (IMG-3.2).
    assert({
      given: 'the reduced transition duration',
      should: 'stay above zero so transitionend still fires',
      actual: parseFloat(reduced['transition-duration'] ?? '0') > 0,
      expected: true,
    });
  });
});

describe('the touch-screen field floor', () => {
  /**
   * What the compiled sheet sets on fields under one touch gate: the coarse-pointer media query
   * (iPhone, Android) or the data-pointer stamp on <html> (desktop-class iPad, the iOS app).
   */
  const coarseFields = (css: Root, gate: 'media' | 'stamp'): Map<string, string> => {
    const decls = new Map<string, string>();
    css.walkRules((rule) => {
      if (!rule.selector.includes('textarea') || !rule.selector.includes('[data-mention-overlay]')) return;
      rule.each((node) => {
        const media = node.type === 'atrule' && node.name === 'media' && node.params === '(pointer: coarse)';
        const stamped = node.type === 'rule' && /\[data-pointer=["']coarse["']\]/.test(node.selector);
        if (gate === 'media' ? !media : !stamped) return;
        (node as AtRule | Rule).walkDecls((decl) => {
          decls.set(decl.prop, decl.value);
        });
      });
    });
    return decls;
  };

  test('fields never drop below 16px, and still scale with the text-size setting', async () => {
    const css = await compile([]);
    const sizes = ['--text-2xs', '--text-xs', '--text-sm', '--text-base', '--text-chat'];

    for (const gate of ['media', 'stamp'] as const) {
      const floor = coarseFields(css, gate);
      assert({
        given: `the type tokens the touch-screen block redefines on fields (${gate} gate)`,
        should: 'floor each at 16px over its own rem value, so a larger root size still enlarges it',
        actual: sizes.map((name) => floor.get(name)),
        expected: sizes.map((name) => `max(16px, ${imagoTokens.get(name)})`),
      });

      assert({
        given: `a field with no size utility (${gate} gate)`,
        should: 'inherit at least 16px',
        actual: floor.get('font-size'),
        expected: 'max(16px, 1em)',
      });
    }
  });
});

describe('the touch and mouse variants', () => {
  /**
   * Each place a class's declarations land: the selectors and media queries between the class
   * rule and the declaration, joined (Tailwind emits nested CSS here).
   */
  const gatesOf = (css: Root, escaped: string): { readonly selector: string; readonly media: string | null }[] => {
    const found: { selector: string; media: string | null }[] = [];
    css.walkRules((rule) => {
      if (!rule.selector.includes(escaped)) return;
      rule.walkDecls((decl) => {
        const selectors: string[] = [];
        let media: string | null = null;
        for (let node: Node | undefined = decl.parent; node !== undefined && node !== rule.parent; node = node.parent) {
          if (node.type === 'rule') selectors.unshift((node as Rule).selector);
          if (node.type === 'atrule' && (node as AtRule).name === 'media') media = (node as AtRule).params;
        }
        found.push({ selector: selectors.join(' '), media });
      });
    });
    return found;
  };

  test('touch: applies on a coarse pointer and on a stamped desktop-class iPad', async () => {
    const css = await compile(['touch:opacity-100']);
    const gates = gatesOf(css, 'touch\\:opacity-100');

    assert({
      given: 'a touch: utility',
      should: 'apply under the coarse-pointer media query (no script needed on iPhone)',
      actual: gates.some((gate) => gate.media === '(pointer: coarse)'),
      expected: true,
    });

    assert({
      given: 'a touch: utility',
      should: 'also apply under <html data-pointer="coarse">, which an iPad in desktop mode needs',
      actual: gates.some((gate) => /\[data-pointer=["']coarse["']\]/.test(gate.selector)),
      expected: true,
    });
  });

  test('mouse: applies to a fine pointer only when the page is not stamped as touch', async () => {
    const css = await compile(['mouse:opacity-100']);
    const gates = gatesOf(css, 'mouse\\:opacity-100');

    assert({
      given: 'a mouse: utility',
      should: 'sit under the fine-pointer media query and exclude a page stamped data-pointer="coarse"',
      actual: gates.some((gate) => gate.media === '(pointer: fine)' && /:not\(.*\[data-pointer=["']coarse["']\]/.test(gate.selector)),
      expected: true,
    });
  });
});

describe('touch-sized frame controls', () => {
  /** What the compiled sheet sets on <body> under one touch gate. */
  const touchTokens = (css: Root, gate: 'media' | 'stamp'): Map<string, string> => {
    const decls = new Map<string, string>();
    css.walkRules((rule) => {
      if (rule.selector !== 'body') return;
      rule.each((node) => {
        const media = node.type === 'atrule' && node.name === 'media' && node.params === '(pointer: coarse)';
        const stamped = node.type === 'rule' && /\[data-pointer=["']coarse["']\]/.test(node.selector);
        if (gate === 'media' ? !media : !stamped) return;
        (node as AtRule | Rule).walkDecls(/^--spacing-/, (decl) => {
          decls.set(decl.prop, decl.value);
        });
      });
    });
    return decls;
  };

  test('head controls, tabs and resize seams grow to a finger on touch', async () => {
    const css = await compile([]);
    const names = [
      '--spacing-head-control',
      '--spacing-tab-bar',
      '--spacing-tab-close',
      '--spacing-tab-min',
      '--spacing-resize-hit',
      '--spacing-resize-half',
    ];
    for (const gate of ['media', 'stamp'] as const) {
      const tokens = touchTokens(css, gate);
      assert({
        given: `a touch screen (${gate} gate)`,
        should: 'make head controls and tabs 44px in a 48px bar, a 32px tab ×, and a 24px seam centred on its rule',
        actual: names.map((name) => tokens.get(name)),
        expected: ['44px', '48px', '32px', '112px', '24px', '12px'],
      });
    }
  });
});
