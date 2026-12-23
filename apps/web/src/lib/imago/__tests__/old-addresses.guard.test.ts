import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Nothing new may be built on an address that has moved (IMX-4.1): /imago/…, /dashboard/… and
 * /settings/… only answer with a redirect. Links inside Imago go through its routing module;
 * this covers what is built outside it: emails, push data, share and copy links, payment
 * returns, the desktop app and server redirects. Read from the syntax tree of every tracked
 * source file, so a comment is not a finding and a quote inside a string is what it is.
 *
 * Each exception says why the old address is right there. A file that needs none is not listed:
 * the last test fails on a stale entry.
 */
const CLASSIC = 'Classic’s own code, only served to its tests (E2E_SERVE_CLASSIC) and deleted with it in IMX-4.3.';
const MAPPED = 'Classic addresses that Imago’s navigation adapter maps to its own screens (retained-adapters/destinations.test.ts checks each one).';
const STORED = 'The address format stored in documents, or its reader: old links in people’s pages must keep working.';
const READS = 'Where the old addresses are recognised, to move them to the new ones.';
const INSTALLED = 'Baked into installed apps, which can meet a server from before the root addresses; the server’s redirect answers it.';
const BYTES = 'Not a page: the address that serves a file’s bytes, which has not moved.';

const ALLOWED: readonly (readonly [where: string, why: string])[] = [
  ['apps/web/src/app/(classic)/dashboard/', CLASSIC],
  ['apps/web/src/app/(classic)/settings/', CLASSIC],
  ['apps/web/src/components/', CLASSIC],
  ['apps/web/src/hooks/useDashboardContext.ts', CLASSIC],
  ['apps/web/src/hooks/useDriveHomeRedirect.ts', CLASSIC],
  ['apps/web/src/hooks/useFileDrop.ts', CLASSIC],
  ['apps/web/src/hooks/usePageNavigation.ts', CLASSIC],
  ['apps/web/src/hooks/usePageRefresh.ts', CLASSIC],
  ['apps/web/src/hooks/useTabSync.ts', CLASSIC],
  ['apps/web/src/lib/dashboard/focus.ts', CLASSIC],
  ['apps/web/src/lib/tabs/tab-navigation.ts', CLASSIC],
  ['apps/web/src/stores/useTabsStore.ts', CLASSIC],
  ['apps/web/src/lib/notifications/resolve-destination.ts', CLASSIC],
  ['apps/web/src/lib/notifications/resolve-push-destination.ts', CLASSIC],
  ['apps/web/src/lib/orgs/payment-routes.ts', CLASSIC],
  ['apps/web/src/imago/retained/', MAPPED],
  ['apps/web/src/imago/retained-adapters/', MAPPED],
  ['apps/web/src/lib/agents/agent-selection.ts', MAPPED],
  ['apps/web/src/lib/commands/command-picker-core.ts', MAPPED],
  ['packages/lib/src/imago/imago-routes.ts', READS],
  ['apps/web/src/lib/imago/page-redirect.ts', READS],
  ['apps/web/src/middleware.ts', READS],
  ['apps/web/src/lib/auth/url-utils.ts', READS],
  ['apps/web/src/imago/ui/frame/native-links/native-links.ts', READS],
  ['apps/web/src/middleware/security-headers.ts', CLASSIC],
  ['apps/web/src/lib/editor/tiptap-mention-config.tsx', STORED],
  ['packages/editor/src/page-mention-node.ts', STORED],
  ['packages/lib/src/publish/neutralize-dashboard-links.ts', STORED],
  ['packages/lib/src/links/page-address.ts', STORED],
  ['packages/lib/src/content-safety/reports.ts', 'The app’s own addresses, which no published site serves: a report about one is refused.'],
  ['apps/web/src/lib/ai/skills/bodies/canvas-websites.ts', STORED],
  ['apps/web/src/lib/ai/skills/bodies/website-or-form.ts', STORED],
  ['apps/web/src/lib/ai/core/inline-instructions.ts', STORED],
  ['apps/web/src/app/api/canvas/file-view-tokens/route.ts', BYTES],
  ['apps/web/src/app/api/canvas/[pageId]/preview/route.ts', BYTES],
  ['packages/lib/src/env-bridge/desktop-pairing.ts', INSTALLED],
  ['apps/desktop/src/shared/app-identity.ts', INSTALLED],
  ['apps/desktop/src/main/local-bridge.ts', INSTALLED],
  ['apps/desktop/src/offline.html', INSTALLED],
  ['apps/ios/capacitor.config.ts', INSTALLED],
  ['apps/ios/public/index.html', INSTALLED],
  ['apps/android/capacitor.config.ts', INSTALLED],
  ['apps/android/public/index.html', INSTALLED],
  ['apps/admin/next.config.ts', 'The admin app’s own /dashboard, on its own host.'],
];

const root = path.resolve(__dirname, '../../../../../..');

/** The old address where a link can start: in a string, or a quote inside markup; alone or after our origin (`${appUrl}`). */
const OLD_ADDRESS = /(?:^|[\s"'(`])(?:\$\{…\}|https?:\/\/(?!github\.com\/)[^/\s"']+)?\/(?:imago|dashboard|settings)(?=[/?#"'`)\s.,:]|$)/;

/** The same names among the choices of a pattern: `/(?:dashboard|api)/`. */
const OLD_NAME_IN_GROUP = /\/[+*?]?\((?:\?[:=!])?(?:[^()]*\|)?(?:imago|dashboard|settings)(?=[|)/(])/;

const isOldAddress = (text: string): boolean => OLD_ADDRESS.test(text) || OLD_NAME_IN_GROUP.test(text);

const sources = (): readonly string[] =>
  execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'apps', 'packages'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n')
    .filter((file) => /\.(?:tsx?|mts|cts|html)$/.test(file) && !/\.(?:test|spec)\.[a-z]+$|__tests__\/|\.d\.ts$|^apps\/e2e\/|test-support\//.test(file));

const oldAddressesIn = (file: string, source: string): string[] => {
  if (file.endsWith('.html')) return source.split('\n').filter(isOldAddress).map((line) => line.trim());
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isImportTypeNode(node)) return;
    const text = ts.isStringLiteralLike(node) || ts.isJsxText(node)
      ? node.text
      : ts.isTemplateExpression(node)
        ? node.templateSpans.reduce((address, span) => `${address}\${…}${span.literal.text}`, node.head.text)
        : ts.isRegularExpressionLiteral(node)
          ? node.text.replaceAll('\\/', '/').replace(/^\/\^?/, '')
          : null;
    if (text !== null && isOldAddress(text)) found.push(text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false));
  return found;
};

const findings = sources().flatMap((file) => {
  const source = readFileSync(path.join(root, file), 'utf8');
  if (!/[/|(:](?:imago|dashboard|settings)/.test(source)) return [];
  return oldAddressesIn(file, source).map((address) => ({ file, address }));
});

const covers = (where: string, file: string): boolean => (where.endsWith('/') ? file.startsWith(where) : file === where);

describe('addresses that have moved', () => {
  it('are built nowhere without a reason', () => {
    const unexplained = findings.filter(({ file }) => !ALLOWED.some(([where]) => covers(where, file)));
    expect(unexplained.map(({ file, address }) => `${file}: ${address.slice(0, 120)}`)).toEqual([]);
  });

  it('are still there wherever an exception says so', () => {
    expect(ALLOWED.map(([where]) => where).filter((where) => !findings.some(({ file }) => covers(where, file)))).toEqual([]);
  });
});

describe('the reader', () => {
  it.each([
    ['a path', "go('/dashboard/x')", 1],
    ['a template', 'go(`${origin}/imago/${id}`)', 1],
    ['an absolute address', "go('https://pagespace.ai/dashboard')", 1],
    ['a link in markup', "const html = '<a href=\"/settings/plan\">';", 1],
    ['the bare address', "go('/imago')", 1],
    ['a pattern', 'const p = /^\\/dashboard\\//;', 1],
    ['a choice in a pattern', 'const p = /^\\/+(?:api|dashboard)(?:\\/|$)/i;', 1],
    ['a choice in a pattern’s source', "new RegExp('\\\\/(?:dashboard(?=\\\\/)|d)')", 1],
    ['an import', "import x from '/imago/x';", 0],
    ['a module path', "import('@/imago/ui/x')", 0],
    ['an org’s own settings, another site’s', 'go(`/orgs/${id}/settings/x`, "https://github.com/settings/apps")', 0],
    ['another word', "go('/settingsx', '/api/settings/x', '/d/x/settings')", 0],
    ['a comment', '// /dashboard/x', 0],
  ])('%s', (_name, source, count) => {
    expect(oldAddressesIn('probe.ts', source)).toHaveLength(count);
  });
});
