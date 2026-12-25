import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { fieldClassesIn } from '../../../scripts/field-classes.mjs';

const sheet = postcss.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'retained.generated.css'), 'utf8'));

/** The retained scale's own value for a token, as its theme layer declares it on the scope. */
const retainedToken = (name: string): string | undefined => {
  let value: string | undefined;
  sheet.walkAtRules('layer', (layer) => {
    if (layer.params !== 'theme' || value !== undefined) return;
    layer.walkDecls(name, (decl) => {
      value ??= decl.value;
    });
  });
  return value;
};

/**
 * What the retained field floor sets, by property, under one touch gate: the coarse-pointer media
 * query, or the <html data-pointer="coarse"> stamp a desktop-class iPad needs (it reports fine).
 */
const retainedFieldFloor = (gate: 'media' | 'stamp' = 'media'): Map<string, string> => {
  const decls = new Map<string, string>();
  const take = (rule: { walkDecls: (fn: (decl: { prop: string; value: string }) => void) => void }) =>
    rule.walkDecls((decl) => {
      decls.set(decl.prop, decl.value);
    });
  if (gate === 'media') {
    sheet.walkAtRules('media', (media) => {
      if (media.params !== '(pointer: coarse)') return;
      media.walkRules((rule) => {
        if (!rule.selector.startsWith(':scope :is(input') || !rule.selector.includes('[data-mention-overlay]')) return;
        take(rule);
      });
    });
    return decls;
  }
  sheet.walkRules((rule) => {
    if (!/^:where\(\[data-pointer='coarse'\]\) :scope :is\(input/.test(rule.selector) || !rule.selector.includes('[data-mention-overlay]')) return;
    take(rule);
  });
  return decls;
};

describe('the retained touch-screen field floor', () => {
  test('retained fields floor against the retained scale, so the text-size setting still scales them', () => {
    const sizes = ['--text-2xs', '--text-xs', '--text-sm', '--text-base', '--text-chat'];
    const floor = retainedFieldFloor();

    assert({
      given: 'a field inside a retained surface on a touch screen',
      should: 'floor each type token at 16px over the retained scale’s own rem (text-base is 1rem there, not imago’s 0.875rem)',
      actual: sizes.map((name) => floor.get(name)),
      expected: sizes.map((name) => `max(16px, ${retainedToken(name)})`),
    });

    const stamped = retainedFieldFloor('stamp');
    assert({
      given: 'a field inside a retained surface on an iPad in desktop mode (stamped, but a fine pointer)',
      should: 'take the same floor as the coarse-pointer query',
      actual: sizes.map((name) => stamped.get(name)),
      expected: sizes.map((name) => floor.get(name)),
    });

    assert({
      given: 'the retained scale',
      should: 'be Tailwind’s default steps plus imago’s chat and 2xs',
      actual: sizes.map(retainedToken),
      expected: ['0.6875rem', '0.75rem', '0.875rem', '1rem', '0.9375rem'],
    });
  });
});

/** Each unlayered rule's declarations by selector: what beats .prose (layered) whatever its specificity. */
const unlayeredRules = (): Map<string, Record<string, string>> => {
  const rules = new Map<string, Record<string, string>>();
  sheet.walkRules((rule) => {
    for (let node: postcss.Node | undefined = rule.parent; node; node = node.parent) {
      if (node.type === 'atrule' && (node as postcss.AtRule).name === 'layer') return;
    }
    const decls: Record<string, string> = {};
    rule.walkDecls((decl) => {
      decls[decl.prop] = decl.value;
    });
    rules.set(rule.selector, decls);
  });
  return rules;
};

describe('a chat bubble’s words', () => {
  const blocks = ':is(p, ul, ol, blockquote, pre, table, h1, h2, h3, h4, h5, h6, hr, figure)';

  test('sit snug inside the bubble, ahead of prose’s own margins', () => {
    const rules = unlayeredRules();

    assert({
      given: 'a user bubble’s prose (.chat-bubble-prose), whose blocks Streamdown wraps out of .prose’s first/last-child reach',
      should: 'set line-height 1.5, 0.5em between blocks, and no margin at the top of the first or the bottom of the last, unlayered',
      actual: [
        rules.get('.chat-bubble-prose'),
        rules.get(`.chat-bubble-prose ${blocks}`),
        rules.get(`.chat-bubble-prose ${blocks}:first-child`),
        rules.get(`.chat-bubble-prose ${blocks}:last-child`),
      ],
      expected: [{ 'line-height': '1.5' }, { 'margin-block': '0.5em' }, { 'margin-top': '0' }, { 'margin-bottom': '0' }],
    });
  });

  test('a collaborator’s bubble has imago’s sunken surface and hairline', () => {
    const declsOf = (selector: string): Record<string, string> => {
      const decls: Record<string, string> = {};
      sheet.walkRules(selector, (rule) => rule.walkDecls((decl) => { decls[decl.prop] = decl.value; }));
      return decls;
    };
    assert({
      given: 'the retained utilities the neutral bubble uses',
      should: 'paint with imago’s own --surface-sunken and --hairline',
      actual: [declsOf('.bg-surface-sunken')['background-color'], declsOf('.border-hairline')['border-color']],
      expected: ['var(--surface-sunken)', 'var(--hairline)'],
    });
  });
});

describe('what the retained stylesheet is built from', () => {
  test('a class named only in a test does not ship', () => {
    const selectors = new Set<string>();
    sheet.walkRules((rule) => {
      selectors.add(rule.selector);
    });

    assert({
      given: 'the build’s sources, with __tests__ folders and *.test.* files excluded',
      should: 'not compile a class that only a test fixture names (the composed-here test’s `m-500` id)',
      actual: selectors.has('.m-500'),
      expected: false,
    });
  });

  test('focus-visible:shadow-none ships in the utilities layer to override the global focus halo', () => {
    const decls: Record<string, string> = {};
    sheet.walkAtRules('layer', (layer) => {
      if (layer.params !== 'utilities') return;
      layer.walkRules('.focus-visible\\:shadow-none', (rule) => {
        rule.walkRules('&:focus-visible', (nested) => {
          nested.walkDecls((decl) => {
            decls[decl.prop] = decl.value;
          });
        });
      });
    });

    assert({
      given: 'the compiled retained utilities stylesheet',
      should: 'emit .focus-visible\\:shadow-none in @layer utilities clearing --tw-shadow and box-shadow so retained inputs suppress globals.css :focus-visible',
      actual: [decls['--tw-shadow'], typeof decls['box-shadow'] === 'string' && decls['box-shadow'].includes('var(--tw-shadow)')],
      expected: ['0 0 #0000', true],
    });
  });

  test('the non-compact composer focus outline ships in the utilities layer', () => {
    const found = new Set<string>();
    sheet.walkAtRules('layer', (layer) => {
      if (layer.params !== 'utilities') return;
      layer.walkRules(/outline/, (rule) => {
        if (/focus-within\\:outline-2/.test(rule.selector)) found.add('outline-2');
        if (/-outline-offset-2/.test(rule.selector)) found.add('offset');
        if (/focus-within\\:outline-ring/.test(rule.selector)) found.add('ring');
      });
    });

    assert({
      given: 'the compiled retained utilities stylesheet',
      should: 'emit the focus-within outline trio the non-compact composer focus indicator is built from',
      actual: [...found].sort(),
      expected: ['offset', 'outline-2', 'ring'],
    });
  });
});

/** Every rule in the sheet whose selector matches, with its declarations. */
const rulesWhere = (match: (selector: string) => boolean): Array<Record<string, string>> => {
  const found: Array<Record<string, string>> = [];
  sheet.walkRules((rule) => {
    if (!match(rule.selector)) return;
    const decls: Record<string, string> = {};
    rule.walkDecls((decl) => {
      decls[decl.prop] = decl.value;
    });
    found.push(decls);
  });
  return found;
};

describe('classic’s iOS-app document rules inside the retained scope', () => {
  test('a retained surface is never pinned over the screen in the iOS app', () => {
    // Classic pins <body> (`.capacitor-ios body { position: fixed; … }`); rescoped, `body` became
    // `:scope`, which would pin every .retained-ui surface (a sheet, the portals) full-screen
    // once Imago stamps capacitor-ios on <html>.
    const pinned = rulesWhere((selector) => /\.capacitor-ios[^,{]*:scope/.test(selector));

    assert({
      given: 'html.capacitor-ios in the iOS app, and the scoped retained styles',
      should: 'carry no rule that positions or sizes the .retained-ui root (Imago’s frame owns the document)',
      actual: pinned,
      expected: [],
    });
  });
});

describe('text fields where WebKit ignores @scope', () => {
  // iOS 26.3 and older apply no @scope rule to an <input> or <textarea>.
  const own = ':where(.retained-ui :is(input, textarea))';
  const parents = ':where(.retained-ui, .retained-ui *)';
  const inScope = new Map<string, string>();
  const outside = new Map<string, string>();
  sheet.walkRules((rule) => {
    const body = rule.nodes.map(String).join(';').replace(/\s+/g, ' ');
    if (rule.selector.startsWith(':where(.retained-ui')) outside.set(rule.selector, body);
    else inScope.set(rule.selector, body);
  });
  const both = (prefix: string, names: readonly string[]) => ({
    actual: names.map((name) => outside.get(`${prefix}${name}`)),
    expected: names.map((name) => inScope.get(name) ?? `${name} is not in the scoped sheet`),
  });

  test('the classes a field names are repeated outside the scope', () => {
    assert({
      given: 'the classes of the chat composer, the shared Input and Textarea, and a checkbox',
      should: 'give a field each one outside @scope too, with the scoped values',
      ...both(own, [
        '.px-2\\.5', '.px-3', '.py-2', '.field-sizing-content', '.max-h-48', '.min-h-\\[36px\\]', '.resize-none', '.leading-relaxed',
        '.h-9', '.border-input', '.min-h-16', '.md\\:text-sm', '.placeholder\\:text-muted-foreground', '.focus-visible\\:ring-\\[3px\\]', '.dark\\:bg-input\\/30',
        '.h-4', '.accent-primary',
      ]),
    });
  });

  test('what the box around a field sets on it is repeated too', () => {
    assert({
      given: 'a stack that spaces its children, and a search dialog that sizes its field',
      should: 'give both outside @scope too, with the scoped values',
      ...both(parents, ['.space-y-2', '.\\[\\&_\\[cmdk-input\\]\\]\\:h-12']),
    });
  });

  test('the touch-screen floor is repeated too', () => {
    const floors = [...outside].filter(([selector]) => selector.endsWith('.retained-ui) :is(input, textarea)')).map(([, body]) => body);
    const stamped: string[] = [];
    sheet.walkRules((rule) => {
      if (rule.selector === ":where([data-pointer='coarse'] .retained-ui) :is(input, textarea)") rule.walkDecls((decl) => void stamped.push(`${decl.prop}: ${decl.value}`));
    });
    assert({
      given: 'a field on a touch screen, by media query or by the stamp',
      should: 'floor every size with the retained scale outside @scope too',
      actual: [floors.length, stamped],
      expected: [1, [...retainedFieldFloor('stamp')].map(([prop, value]) => `${prop}: ${value}`)],
    });
  });
});

describe('fieldClassesIn()', () => {
  test('the classes a source gives its fields', () => {
    const code = `
      import { cn } from '@/lib/utils';
      const base = 'h-9 px-3';
      const tone = (bad: boolean) => (bad ? 'border-destructive' : 'border-input');
      export const Form = ({ className, bad }) => (
        <div className="space-y-2">
          <Search.Input className={cn(base, tone(bad), className)} />
          <textarea className={\`resize-none \${bad ? 'bg-muted' : ''}\`} />
          <Button className="gap-1" />
        </div>
      );`;
    assert({
      given: 'fields that name classes directly, through a constant, a function and a template',
      should: 'answer all of them and nothing of the elements around',
      actual: [...fieldClassesIn(code)].sort(),
      expected: ['bg-muted', 'border-destructive', 'border-input', 'h-9', 'px-3', 'resize-none'],
    });
  });

  test('a field that takes its classes from another file', () => {
    const code = `import { fieldClass } from 'some-package'; export const F = () => <input className={fieldClass} />;`;
    assert({
      given: 'an imported class name',
      should: 'refuse, so the field is not left out unnoticed',
      actual: (() => { try { fieldClassesIn(code, 'f.tsx'); return 'read'; } catch (error) { return String(error).includes('f.tsx') && String(error).includes('fieldClass'); } })(),
      expected: true,
    });
  });
});
