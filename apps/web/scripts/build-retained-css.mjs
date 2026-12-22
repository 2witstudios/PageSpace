import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';

const appRoot = path.resolve(import.meta.dirname, '..');
const classicSource = path.resolve(appRoot, '../web/src/app/globals.css');
const source = path.join(appRoot, 'src/retained-adapters/retained.source.css');
const imagoGlobals = await readFile(path.join(appRoot, 'src/app/globals.css'), 'utf8');
/** One of imago's type tokens, read from its theme so retained text sizes never drift from it. */
const imagoToken = (name) => {
  // The @theme token itself (a plain rem), not the touch-screen floor's max(16px, …) override.
  const match = imagoGlobals.match(new RegExp(`--${name}:\\s*([0-9.]+rem);`));
  if (match === null) throw new Error(`imago's globals.css has no --${name} token`);
  return match[1].trim();
};
let css = await readFile(classicSource, 'utf8');
css = css.replace('../styles/tiptap.css', '../retained/styles/tiptap.css');
// Imago's global stylesheet already shares this treatment with Classic.
css = css.replace('@import "../styles/scrollbars.css";\n', '');
// Explicit scan of retained features, not the classic application shell.
css = css.replace('@import "tailwindcss";', '@import "tailwindcss" source(none);');
// No @tailwindcss/typography: classic never loads it, so its `prose` classes are inert there and
// retained markdown (a channel's <pre>, inline code, bullets) must look as it does in classic.
// @source paths relative to the stylesheet itself, so the committed source CSS names no machine's
// checkout: Tailwind and the lint's better-tailwindcss both resolve them against this file.
const fromSource = (dir) => path.relative(path.dirname(source), path.join(appRoot, dir)).split(path.sep).join('/') || '.';
css += `\n@source "${fromSource('src/retained')}";\n@source "${fromSource('src/retained-adapters')}";\n`;
// Tests are not the product: a class named only in a test (`m-500` from a fixture id) must not
// ship in the stylesheet.
for (const dir of ['src/retained', 'src/retained-adapters']) {
  css += `@source not "${fromSource(dir)}/**/__tests__/**";\n@source not "${fromSource(dir)}/**/*.test.*";\n`;
}
css += `
/* Inside Imago's phone frame (data-tier="phone"), as imago's own \`phone:\` variant: a retained
   surface restyles itself for the phone (the floating composer, Send, the viewer's bubbles), with
   the phone palette's shadows as variables (src/app/theme/phone.css). */
@custom-variant phone (&:where([data-tier="phone"] *));
`;
css += `
@theme inline { --color-destructive-foreground: #fff; }
/* Imago C v3 palette (IMC-1.2): the same names imago's own utilities use, so a
   re-skinned classic component reads bg-spine, bg-tint, text-type-doc... The
   values live once, on imago's :root (src/app/theme/v3.css). */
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
for (const node of [...root.nodes]) {
  if (node.type === 'atrule' && ['property', 'keyframes', '-webkit-keyframes', 'charset', 'layer'].includes(node.name) && (node.name !== 'layer' || !node.nodes)) output.append(node);
  else scoped.append(node);
}
output.append(scoped);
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
`));
await writeFile(path.join(appRoot, 'src/retained-adapters/retained.generated.css'), `/* Generated by scripts/build-retained-css.mjs; scoped classic feature styles. */\n${output.toString()}\n`);
console.log('Built scoped retained styles');
