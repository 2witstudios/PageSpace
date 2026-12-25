import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { classicPathname, imagoHref } from './navigation';

/**
 * Every /dashboard, /settings and /account address Imago's code names, and the screen it opens
 * (IMX-4.5). An address with no route of its own falls back to its nearest parent, which is right
 * for an old bookmark and wrong for a link in the app: it would drop the page the link names. So
 * the addresses are read from the source, and each must be listed here. `idN` stands for the Nth
 * `${…}` in the address.
 */
const DESTINATIONS: Readonly<Record<string, string>> = {
  // Classic addresses kept in the copied code.
  '/dashboard': '/',
  '/dashboard/activity': '/account/activity',
  '/dashboard/agents': '/account/agents',
  '/dashboard/calendar': '/account/calendar',
  '/dashboard/channels': '/account/messages',
  '/dashboard/connections': '/account/connections',
  '/dashboard/dms/id1': '/dm/id1',
  '/dashboard/drives': '/account/drives',
  '/dashboard/tasks': '/account/tasks',
  '/dashboard/trash': '/account/trash',
  '/dashboard/id1': '/id1',
  '/dashboard/id1/id2': '/id1/files/id2',
  '/dashboard/id1/id2?conversationId=id3': '/id1/files/id2?conversationId=id3',
  '/dashboard/id1/agents': '/id1/agents',
  '/dashboard/id1/calendar': '/id1/calendar/view',
  '/dashboard/id1/workflows': '/id1/workflows/view',
  '/dashboard/id1/members': '/id1/members/all',
  '/dashboard/id1/members/id2': '/id1/members/id2',
  '/dashboard/id1/members/invite': '/id1/members/invite',
  '/dashboard/id1/settings': '/id1/settings',
  '/dashboard/id1/settings/integrations': '/id1/settings/integrations',
  '/dashboard/id1/settings/wallet': '/id1/settings/wallet',
  '/dashboard/id1/tasks/id2': '/id1/tasks/id2',
  '/settings': '/account',
  '/settings/account': '/account/profile',
  '/settings/backups/id1/snapshot': '/account/backups/id1/snapshot',
  '/settings/backups?restore=id1': '/account/backups?restore=id1',
  '/settings/plan?checkout=pending': '/account/plan?checkout=pending',
  '/settings/usage/wallets': '/account/wallets',
  '/settings/agent-accounts': '/account/agent-accounts',
  '/settings/backups': '/account/backups',
  '/settings/billing': '/account/billing',
  '/settings/commands': '/account/commands',
  '/settings/integrations': '/account/integrations',
  '/settings/integrations/google-calendar': '/account/integrations/google-calendar',
  '/settings/mcp': '/account/mcp',
  '/settings/plan': '/account/plan',
  '/settings/usage': '/account/usage',
  // Built from a variable (a section, a selection) or by the server, so no literal names them.
  '/dashboard/id1/channels': '/id1/messages',
  '/dashboard/id1/files': '/id1/files',
  '/dashboard/id1/tasks': '/id1/tasks',
  '/dashboard/id1/activity': '/id1/activity/view',
  '/dashboard/id1/trash': '/id1/trash/view',
  '/dashboard/id1/channels/id2': '/id1/messages/id2',
  '/dashboard/id1/id2?conversationId=id3&messageId=id4': '/id1/files/id2?conversationId=id3&messageId=id4',
  '/dashboard/id1/agents?workspace=id2&c=id3&agent=id4': '/id1/agents?workspace=id2&c=id3&agent=id4',
  '/dashboard/agents?workspace=id1&c=id2': '/account/agents?workspace=id1&c=id2',
  '/dashboard/calendar?eventId=id1': '/account/calendar?eventId=id1',
  '/settings/local-envs/connect/id1': '/account/local-envs/connect/id1',
  '/dashboard?c=id1': '/c/id1',
  // Imago's own addresses, passed through.
  '/account': '/account',
  '/account/account': '/account/account',
  '/account/agent-accounts': '/account/agent-accounts',
  '/account/backups': '/account/backups',
  '/account/backups/id1/snapshot': '/account/backups/id1/snapshot',
  '/account/billing': '/account/billing',
  '/account/claimed-agents': '/account/claimed-agents',
  '/account/commands': '/account/commands',
  '/account/connections': '/account/connections',
  '/account/display': '/account/display',
  '/account/drives': '/account/drives',
  '/account/hotkeys': '/account/hotkeys',
  '/account/integrations': '/account/integrations',
  '/account/integrations/google-calendar': '/account/integrations/google-calendar',
  '/account/legal': '/account/legal',
  '/account/legal/oss-licenses': '/account/legal/oss-licenses',
  '/account/local-envs': '/account/local-envs',
  '/account/local-mcp': '/account/local-mcp',
  '/account/mcp': '/account/mcp',
  '/account/notifications': '/account/notifications',
  '/account/organizations': '/account/organizations',
  '/account/organizations?createOrg=1': '/account/organizations?createOrg=1',
  '/account/overview': '/account/overview',
  '/account/personalization': '/account/personalization',
  '/account/plan': '/account/plan',
  '/account/plan?id1': '/account/plan?id1',
  '/account/privacy': '/account/privacy',
  '/account/profile': '/account/profile',
  '/account/storage': '/account/storage',
  '/account/trash': '/account/trash',
  '/account/usage': '/account/usage',
  '/account/wallets': '/account/wallets',
};

const src = path.resolve(__dirname, '..');
const filesUnder = (root: string): string[] =>
  readdirSync(root, { recursive: true, encoding: 'utf8' }).map((file) => path.join(root, file));

/** The adapter itself, and the one component that only compares with an old address. */
const NOT_LINKS = [path.join(__dirname, 'navigation.ts'), path.resolve(src, '../components/DeepLinkHandler.tsx')];
const isSource = (file: string): boolean =>
  /\.tsx?$/.test(file) && !/\.test\.tsx?$|__tests__/.test(file) && !NOT_LINKS.includes(file);

const ADDRESS = /^\/(?:dashboard|settings|account)(?=[/?#]|$)\S*$/;

/** The addresses a file's strings hold, read from its syntax tree, so comments and nested quotes are what they are. */
const addressesIn = (source: string, file = 'probe.tsx'): string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const text = ts.isStringLiteralLike(node)
      ? node.text
      : ts.isTemplateExpression(node)
        ? node.templateSpans.reduce((address, span, index) => `${address}id${index + 1}${span.literal.text}`, node.head.text)
        : null;
    if (text !== null && ADDRESS.test(text)) found.push(text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false));
  return found;
};

const addressesInSource = (): string[] => [
  ...new Set(
    [
      ...['retained-adapters', 'ui', 'lib'].map((area) => path.join(src, area)),
      ...['app/(imago)', 'components', 'contexts', 'hooks', 'lib', 'services', 'stores'].map((area) => path.resolve(src, '..', area)),
    ]
      .flatMap(filesUnder)
      .filter(isSource)
      .map((file) => [file, readFileSync(file, 'utf8')] as const)
      .filter(([, source]) => /\/(?:dashboard|settings|account)/.test(source))
      .flatMap(([file, source]) => addressesIn(source, file)),
  ),
].sort();

const app = path.resolve(src, '../app/(imago)');
/** Imago's routes as its own paths, from disk: d/[driveId]/tasks/[pageId] is /[driveId]/tasks/[pageId]. The catch-all is its 404 page, no screen. */
const routes = filesUnder(app)
  .filter((file) => path.basename(file) === 'page.tsx' && path.dirname(file) !== path.join(app, '[[...missing]]'))
  .map((file) => path.relative(app, path.dirname(file)).split(path.sep).filter((part) => !/^\(.*\)$/.test(part)))
  .map((parts) => `/${(parts[0] === 'd' ? parts.slice(1) : parts).join('/')}`);
const screens = routes.map(
  (route) => new RegExp(`^${route.replace(/\/\[\[\.\.\.[^\]]+\]\]/g, '(/.+)?').replace(/\[[^\]]+\]/g, '[^/]+')}$`),
);
const idsIn = (address: string): string[] => address.match(/id\d+/g) ?? [];

describe('every address Imago’s code links to opens its own screen', () => {
  it('lists each address in the source; add a new one with the screen it should open', () => {
    expect(addressesInSource().filter((address) => !(address in DESTINATIONS))).toEqual([]);
  });

  it.each(Object.entries(DESTINATIONS))('%s opens %s', (address, screen) => {
    expect(imagoHref(address)).toBe(screen);
    expect(idsIn(screen)).toEqual(idsIn(address));
    const pathname = screen.split(/[?#]/, 1)[0];
    expect(pathname === '/' || screens.some((pattern) => pattern.test(pathname))).toBe(true);
  });
});

describe('the addresses read from the source', () => {
  it.each([
    ['after an image/* string', `<input accept="image/*" />; const a = '/dashboard/tasks'; /* end */`, ['/dashboard/tasks']],
    ['with quotes and spaces inside its ${…}', "push(`/dashboard/${ids['a b'] ?? \"none\"}/tasks`)", ['/dashboard/id1/tasks']],
    ['with a template inside its ${…}', 'push(`/dashboard/${`${a}-b`}?x=${b}`)', ['/dashboard/id1?x=id2']],
    ['in an attribute', '<Link href="/settings/plan" />', ['/settings/plan']],
    ['in a comment', "// '/dashboard/a'\n/* '/dashboard/b' */ const c = 1;", []],
    ['in a sentence', "const text = '/dashboard is classic';", []],
  ])('%s', (_, source, expected) => {
    expect(addressesIn(source)).toEqual(expected);
  });
});

describe('a screen that writes its own address back stays where it is', () => {
  // usePathname gives retained code the classic shape, and useRouter maps it back (canvas tabs, chat context).
  const withAnId = routes.filter((route) => route.includes('[') && !route.startsWith('/p/') && !route.startsWith('/c/'));
  it.each(withAnId)('%s', (route) => {
    const pathname = route.replace(/\[\[\.\.\.[^\]]+\]\]/, 'folder1/folder2').replace(/\[([^\]]+)\]/g, '$1');
    // The tools whose pane and screen are one classic page come back to the screen.
    const isPane = /^\/driveId\/(calendar|workflows|activity|trash|members)$/.test(pathname);
    expect(imagoHref(classicPathname(pathname))).toBe(isPane ? `${pathname}/${pathname.endsWith('members') ? 'all' : 'view'}` : pathname);
  });
});
