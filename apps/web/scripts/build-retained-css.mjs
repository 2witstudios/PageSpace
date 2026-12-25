import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import { fieldClassesOf } from './field-classes.mjs';

const appRoot = path.resolve(import.meta.dirname, '..');
const classicSource = path.join(appRoot, 'src/app/globals.css');
const source = path.join(appRoot, 'src/imago/retained-adapters/retained.source.css');
const imagoGlobals = await readFile(path.join(appRoot, 'src/app/(imago)/globals.css'), 'utf8');
/** One of imago's type tokens, read from its theme so retained text sizes never drift from it. */
const imagoToken = (name) => {
  // The @theme token itself (a plain rem), not the touch-screen floor's max(16px, …) override.
  const match = imagoGlobals.match(new RegExp(`--${name}:\\s*([0-9.]+rem);`));
  if (match === null) throw new Error(`imago's globals.css has no --${name} token`);
  return match[1].trim();
};
let css = await readFile(classicSource, 'utf8');
// Classic leaves Imago's folders out of its own scan; the retained features are exactly what this
// one is for, so those lines (and nothing else) are dropped.
const withoutImagoExclusions = css.replace(/\/\* Imago lives in this app[^*]*\*\/\n(?:@source not "[^"]*";\n)+\n?/, '');
if (withoutImagoExclusions === css) throw new Error("classic's globals.css no longer excludes Imago's folders");
css = withoutImagoExclusions;
// Classic's own paths, seen from one folder deeper (src/imago/retained-adapters, not src/app).
// Its streamdown line names a folder that does not exist from there (apps/node_modules), so it
// matches nothing in classic; it is dropped here, or the retained styles would gain classes
// classic does not have.
css = css.replace('@source "../../../node_modules/streamdown/dist/*.js";\n', '');
css = css.replaceAll('@source "../../../../packages/', '@source "../../../../../packages/');
css = css.replace('../styles/tiptap.css', '../../styles/tiptap.css');
// Imago's global stylesheet already shares this treatment with Classic.
css = css.replace('@import "../styles/scrollbars.css";\n', '');
// Explicit scan of retained features, not the classic application shell.
css = css.replace('@import "tailwindcss";', '@import "tailwindcss" source(none);');
// No @tailwindcss/typography: classic never loads it, so its `prose` classes are inert there and
// retained markdown (a channel's <pre>, inline code, bullets) must look as it does in classic.
// @source paths relative to the stylesheet itself, so the committed source CSS names no machine's
// checkout: Tailwind and the lint's better-tailwindcss both resolve them against this file.
const fromSource = (dir) => path.relative(path.dirname(source), path.join(appRoot, dir)).split(path.sep).join('/') || '.';
css += `\n@source "${fromSource('src/imago/retained')}";\n@source "${fromSource('src/imago/retained-adapters')}";\n`;
// Tests are not the product: a class named only in a test (`m-500` from a fixture id) must not
// ship in the stylesheet.
for (const dir of ['src/imago/retained', 'src/imago/retained-adapters']) {
  css += `@source not "${fromSource(dir)}/**/__tests__/**";\n@source not "${fromSource(dir)}/**/*.test.*";\n`;
}
// A retained copy that matched its original is gone, and Imago renders the original (IMX-3). Its
// classes still have to be in this sheet, so every original Imago's code reaches is scanned too:
// found by following imports, so no fold can leave a control unstyled.
const srcRoot = path.join(appRoot, 'src');
const imagoRoots = [path.join(srcRoot, 'imago'), path.join(srcRoot, 'app/(imago)')];
const isTest = (file) => /\.test\.|[\\/]__tests__[\\/]/.test(file);
const resolveImport = (from, spec) => {
  const base = spec.startsWith('@/') ? path.join(srcRoot, spec.slice(2)) : path.resolve(path.dirname(from), spec);
  return ['.tsx', '.ts', '/index.tsx', '/index.ts', ''].map((end) => base + end).find((file) => /\.tsx?$/.test(file) && existsSync(file));
};
const STATIC_IMPORT = /^\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s*)?['"]((?:@\/|\.)[^'"]+)['"]/gm;
const DYNAMIC_IMPORT = /import\(\s*['"]((?:@\/|\.)[^'"]+)['"]\s*\)/g;
/** The modules a file loads: `import type` is erased, so it brings no markup with it. */
const importsOf = async (file) => {
  const code = await readFile(file, 'utf8');
  return [...code.matchAll(STATIC_IMPORT), ...code.matchAll(DYNAMIC_IMPORT)]
    .map((match) => resolveImport(file, match[1]))
    .filter((found) => found !== undefined);
};
const listed = await Promise.all(
  imagoRoots.map(async (root) => (await readdir(root, { recursive: true })).map((file) => path.join(root, file))),
);
const imagoFiles = listed
  .flat()
  .filter((file) => /\.tsx?$/.test(file) && !isTest(file));
const seen = new Set(imagoFiles);
for (const file of seen) for (const found of await importsOf(file)) seen.add(found);
const originals = [...seen]
  .filter((file) => !imagoRoots.some((root) => file.startsWith(root + path.sep)) && !isTest(file))
  .map((file) => fromSource(path.relative(appRoot, file)))
  .sort();
for (const file of originals) css += `@source "${file}";\n`;
css += `
/* Inside Imago's phone frame (data-tier="phone"), as imago's own \`phone:\` variant: a retained
   surface restyles itself for the phone (the floating composer, Send, the viewer's bubbles), with
   the phone palette's shadows as variables (src/app/(imago)/theme/phone.css). */
@custom-variant phone (&:where([data-tier="phone"] *));
`;
css += `
@theme inline { --color-destructive-foreground: #fff; }
/* Imago C v3 palette (IMC-1.2): the same names imago's own utilities use, so a
   re-skinned classic component reads bg-spine, bg-tint, text-type-doc... The
   values live once, on imago's :root (src/app/(imago)/theme/v3.css). */
@theme inline {
  --color-spine: var(--spine); --color-spine-ink: var(--spine-ink); --color-tint: var(--tint);
  --color-tab-bar: var(--tab-bar); --color-fill: var(--fill); --color-accent-deep: var(--accent-deep);
  --color-status-success: var(--status-success); --color-status-warning: var(--status-warning);
  --color-status-warning-ink: var(--status-warning-ink); --color-status-danger: var(--status-danger);
  --color-notice: var(--notice); --color-notice-ink: var(--notice-ink);
  --color-type-doc: var(--type-doc); --color-type-tasks: var(--type-tasks); --color-type-sheet: var(--type-sheet);
  --color-type-channel: var(--type-channel); --color-type-folder: var(--type-folder); --color-type-agent: var(--type-agent);
  --color-type-canvas: var(--type-canvas); --color-type-code: var(--type-code); --color-type-file: var(--type-file);
  --color-surface-sunken: var(--surface-sunken); --color-hairline: var(--hairline);
}
.dark { color-scheme: dark; }
.retained-ui { isolation: isolate; }
.middle-section-scroll { overflow-y: auto; }
.editor-readonly { cursor: default; }
.find-highlight { background-color: #fef08a; }
.find-highlight-current { background-color: #fbbf24; }
.prose-xs { font-size: .75rem; }
/* The chat's reading size, from imago's own scale (text-chat, text-2xs), so the chat reads larger
   than the sidebar and scales with the text-size setting. Unlayered, so it wins over any
   utility font size; em-relative children follow it. */
@theme { --text-2xs: ${imagoToken('text-2xs')}; --text-chat: ${imagoToken('text-chat')}; }
.prose-chat { font-size: var(--text-chat); }
/* A chat bubble's words, snug: a one-line message is one line of text-chat inside the bubble's
   padding. Streamdown puts its blocks in a wrapper of its own (div.space-y-4), so a bubble's first
   block kept its top margin and its last block the bottom one. Unlayered, so this wins over
   space-y-4 and each block's my-*. */
.chat-bubble-prose { line-height: 1.5; }
.chat-bubble-prose :is(p, ul, ol, blockquote, pre, table, h1, h2, h3, h4, h5, h6, hr, figure) { margin-block: 0.5em; }
.chat-bubble-prose :is(p, ul, ol, blockquote, pre, table, h1, h2, h3, h4, h5, h6, hr, figure):first-child { margin-top: 0; }
.chat-bubble-prose :is(p, ul, ol, blockquote, pre, table, h1, h2, h3, h4, h5, h6, hr, figure):last-child { margin-bottom: 0; }
.prose-red { --tw-prose-body: var(--color-red-700); }
.holographic-card { position: relative; }
`;
await writeFile(source, css);
const result = await postcss([tailwind({ base: appRoot, optimize: false })]).process(css, { from: source });
const root = result.root;
/** A type token as the compiled retained theme declares it (Tailwind's scale plus imago's two). */
const retainedToken = (name) => {
  let value;
  root.walkAtRules('layer', (layer) => {
    if (layer.params !== 'theme' || value !== undefined) return;
    layer.walkDecls(name, (decl) => { value ??= decl.value; });
  });
  if (value === undefined) throw new Error(`the retained theme has no ${name}`);
  return value;
};
const fieldFloor = ['--text-2xs', '--text-xs', '--text-sm', '--text-base', '--text-chat']
  .map((name) => `${name}: max(16px, ${retainedToken(name)});`)
  .join(' ');
const scoped = postcss.atRule({ name: 'scope', params: '(.retained-ui)' });
const output = postcss.root();
root.walkRules(rule => {
  // Classic's iOS-app document layout (`.capacitor-ios body { position: fixed; … }` and its
  // scroll-lock twin) pins <body>. Rescoped, `body` would become `:scope` and pin every
  // .retained-ui surface over the screen once Imago stamps capacitor-ios on <html>. Imago's
  // frame owns the document (it pads itself by the safe areas), so these rules are not carried.
  if (/\.capacitor-ios\s+body\b/.test(rule.selector)) {
    rule.remove();
    return;
  }
  rule.selector = rule.selector.replace(/:root\b/g, ':scope').replace(/\bhtml\b/g, ':scope').replace(/\bbody\b/g, ':scope');
  if (rule.selector === '.dark') rule.selector = ':scope.dark';
});
// WebKit before 26.4 (iOS 26.3 and older) applies no @scope rule to an <input> or <textarea>, so a
// field would lose every class it names, and what the box around it sets on its children. Those rules
// are repeated outside the scope: same layer, same specificity, same values, and a scoped rule wins
// over an unscoped one, so where @scope works nothing changes.
const FIELDS = ':is(input, textarea)';
// Imago's own fields are styled by its global sheet, which has no @scope.
const isImagosOwn = (file) => [path.join(srcRoot, 'imago/ui'), path.join(srcRoot, 'app/(imago)')].some((dir) => file.startsWith(dir + path.sep));
const fieldClasses = await fieldClassesOf([...seen].filter((file) => file.endsWith('.tsx') && !isTest(file) && !isImagosOwn(file)));
/** `space-y-2` or `*:w-full` on a box, or a class that names the field inside it: they reach a field through its parent. */
const reachesField = (selector) =>
  /^:(?:where|is)\(& >? ?(?:\*|:not\(:(?:last|first)-child\))\)$/.test(selector) || /&\s.*(?:\binput\b|textarea|cmdk-input\])$/.test(selector);
const fieldBase = postcss.atRule({ name: 'layer', params: 'base' });
const fieldUtilities = postcss.atRule({ name: 'layer', params: 'utilities' });
root.walkAtRules('layer', (layer) => {
  layer.each((rule) => {
    if (rule.type !== 'rule') return;
    if (layer.params === 'base' && rule.selector === '*') fieldBase.append(rule.clone({ selector: `:where(.retained-ui ${FIELDS})` }));
    if (layer.params !== 'utilities' || !/^\.(?:\\.|[\w-])+$/.test(rule.selector)) return;
    let isParents = false;
    rule.walkRules((nested) => { isParents ||= reachesField(nested.selector); });
    if (isParents) fieldUtilities.append(rule.clone({ selector: `:where(.retained-ui, .retained-ui *)${rule.selector}` }));
    else if (fieldClasses.has(rule.selector.slice(1).replace(/\\(.)/g, '$1'))) {
      fieldUtilities.append(rule.clone({ selector: `:where(.retained-ui ${FIELDS})${rule.selector}` }));
    }
  });
});
for (const node of [...root.nodes]) {
  if (node.type === 'atrule' && ['property', 'keyframes', '-webkit-keyframes', 'charset', 'layer'].includes(node.name) && (node.name !== 'layer' || !node.nodes)) output.append(node);
  else scoped.append(node);
}
output.append(scoped, fieldBase, fieldUtilities);
output.append(postcss.parse(`
@scope (.retained-ui) {
  :scope {
    --font-sans: var(--font-body);
    --font-mono: var(--font-face-mono), monospace;
    font-family: var(--font-body);
    font-size: 0.875rem;
    color: var(--foreground);
    line-height: 1.6;
  }
  /* Touch screens: imago's globals.css floors fields at 16px over IMAGO's scale (text-base
     0.875rem). Retained fields size from Tailwind's scale (text-base 1rem), so they are floored
     again over their own rems; unlayered, this wins over imago's layered rule, and a larger
     text-size setting still enlarges them past 16px. An iPad in desktop-class mode reports a fine
     pointer, so <html data-pointer="coarse"> (stamped pre-paint) floors them too; only the
     subject of a scoped selector has to be in scope, so the stamp can sit above :scope. */
  @media (pointer: coarse) {
    :scope :is(input, textarea, [data-mention-overlay], select, [contenteditable]:not([contenteditable='false'])) {
      ${fieldFloor}
    }
  }
  :where([data-pointer='coarse']) :scope :is(input, textarea, [data-mention-overlay], select, [contenteditable]:not([contenteditable='false'])) {
    ${fieldFloor}
  }
}
/* The same floor for the fields WebKit before 26.4 leaves out of @scope. */
@media (pointer: coarse) {
  :where(.retained-ui) ${FIELDS} { ${fieldFloor} }
}
:where([data-pointer='coarse'] .retained-ui) ${FIELDS} { ${fieldFloor} }
`));
await writeFile(path.join(appRoot, 'src/imago/retained-adapters/retained.generated.css'), `/* Generated by scripts/build-retained-css.mjs; scoped classic feature styles. */\n${output.toString()}\n`);
console.log('Built scoped retained styles');
