// Edge-safe leaf (no imports): apps/web's middleware imports it, so it must
// never pull in Node-only code.

/** Where Imago is served on PageSpace's own origin (the route folder apps/web/src/app/(imago)/imago). */
export const IMAGO_BASE_PATH = '/imago';

/** Classic's signed-in home. */
export const CLASSIC_HOME_PATH = '/dashboard';

/** The runtime environment Imago's availability is read from. */
export type ImagoEnv = { readonly IMAGO_ENABLED?: string | undefined };

/**
 * Whether this deployment serves Imago, read from the runtime `IMAGO_ENABLED`
 * (only the exact value "true"). It is a runtime flag, never a build-time one:
 * every deployment runs the same web image and any of them can turn Imago off,
 * so only the process environment can say whether /imago exists here. The default
 * reads `process.env.IMAGO_ENABLED` by its literal name, which is what lets
 * Next expose it to the edge middleware at runtime.
 */
export function isImagoServed(env: ImagoEnv = { IMAGO_ENABLED: process.env.IMAGO_ENABLED }): boolean {
  return env.IMAGO_ENABLED === 'true';
}

/** Cross-drive sections under /dashboard/<section>, each a page of Imago's account area. */
const ACCOUNT_SECTIONS: ReadonlyMap<string, string> = new Map([
  ['channels', 'messages'],
  ['tasks', 'tasks'],
  ['calendar', 'calendar'],
  ['activity', 'activity'],
  ['trash', 'trash'],
  ['agents', 'agents'],
  ['connections', 'connections'],
  ['storage', 'storage'],
  ['drives', 'drives'],
]);

/** A drive's single-screen tools: Imago opens their screen at /<drive>/<tool>/view. */
const SCREEN_TOOLS: ReadonlySet<string> = new Set(['calendar', 'workflows', 'activity', 'trash']);

/** Drive settings pages, at the same name in Imago (`overview` is Imago's own; its copied code can name it). */
const DRIVE_SETTINGS_PAGES: ReadonlySet<string> = new Set([
  'backups', 'commands', 'context', 'danger', 'domains', 'environments', 'general', 'integrations', 'overview', 'roles', 'wallet',
]);

/** Account settings pages (/settings/<path>) at the same path under Imago's /account. */
const ACCOUNT_SETTINGS_PAGES: ReadonlySet<string> = new Set([
  'agent-accounts', 'ai', 'backups', 'billing', 'commands', 'display', 'hotkeys', 'integrations',
  'integrations/google-calendar', 'legal', 'legal/oss-licenses', 'local-envs', 'local-envs/connect', 'local-mcp',
  'mcp', 'notifications', 'personalization', 'plan', 'privacy', 'usage',
]);

/** Account settings pages Imago names differently. */
const RENAMED_ACCOUNT_SETTINGS: ReadonlyMap<string, string> = new Map([
  ['account', 'profile'],
  // /account/agents is Imago's Agents console; these are the AI agents a person claimed and pays for.
  ['agents', 'claimed-agents'],
  ['usage/wallets', 'wallets'],
]);

/** Organization settings pages (/orgs/<org>/settings/<page>), at the same path in Imago. */
const ORG_SETTINGS_PAGES: ReadonlySet<string> = new Set([
  'attention', 'audit', 'billing', 'danger', 'drives', 'general', 'members', 'policies', 'security',
]);

/**
 * `c` names a conversation. On the Agents console (/dashboard/agents and
 * /dashboard/<drive>/agents) Imago's Console opens it too. On classic's home and a drive's own
 * address it is the assistant's conversation, which Imago opens at /c/<conversation> (IMX-4.6).
 * Classic wrote it there by itself, so a drive link somebody shares carries their conversation:
 * the drive rides along (`?drive=`), to open when the conversation is not the viewer's.
 * On any other page it only said what the sidebar assistant was showing, so the page opens
 * without it and without the message it points at.
 */
const CONVERSATION_PARAM = 'c';
const GLOBAL_CONVERSATION_PARAMS: readonly string[] = [CONVERSATION_PARAM, 'messageId'];
/** Whether this could be an id: it is one plain address segment, never `..`. */
export const isPlainId = (id: string | null | undefined): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const isChatHome = (segments: readonly string[]): boolean =>
  segments.length === 0 ||
  (segments.length === 1 && isPlainSegment(segments[0]) && segments[0] !== 'dms' && !ACCOUNT_SECTIONS.has(segments[0]));

/** Imago's address, without /imago, for a conversation known only by its id; null when that is no id. */
export const imagoConversationPath = (conversationId: string | null): string | null =>
  isPlainId(conversationId) ? `/c/${conversationId}` : null;
const isAgentsConsole = (segments: readonly string[]): boolean =>
  (segments.length === 1 && segments[0] === 'agents') || (segments.length === 2 && segments[1] === 'agents');

/**
 * `/dashboard/<drive>/settings/environments?env=<id>` opens one computer's access level.
 * Everything that builds this link (the desktop menu's "Edit permissions", the owner's
 * machine and approval lists) shows its owner their own computer, which Imago manages
 * under the account's local environments, whichever drive it is paired to.
 */
const COMPUTER_PARAM = 'env';
const COMPUTER_ROUTE = '/account/local-envs';
const isComputerLink = (segments: readonly string[], params: URLSearchParams): boolean =>
  segments.length === 3 && segments[1] === 'settings' && segments[2] === 'environments' &&
  isPlainSegment(segments[0]) && Boolean(params.get(COMPUTER_PARAM));

const isPlainSegment = (segment: string): boolean =>
  segment.length > 0 && segment !== '.' && segment !== '..';

/** The Imago path, basePath-relative, for classic /dashboard segments; null when there is no such page. */
function dashboardRoute(segments: readonly string[]): string | null {
  if (!segments.every(isPlainSegment)) return null;
  const [first, second, third, ...rest] = segments;
  if (first === undefined) return '';

  if (first === 'dms') {
    if (third !== undefined) return null;
    return second === undefined ? '/dm' : `/dm/${second}`;
  }
  if (first === 'channels' && second !== undefined) {
    return third === undefined ? `/p/${second}` : null;
  }
  const accountSection = ACCOUNT_SECTIONS.get(first);
  if (accountSection !== undefined) {
    return second === undefined ? `/account/${accountSection}` : null;
  }

  // Everything else is a drive: /dashboard/<driveId>/…
  const drive = `/${first}`;
  if (second === undefined) return drive;
  switch (second) {
    case 'channels':
      if (third === undefined) return `${drive}/messages`;
      return rest.length === 0 ? `${drive}/messages/${third}` : null;
    case 'tasks': {
      // A task's page, or a smart view (/tasks/view/<view>): links inside Imago name both.
      const depth = third === 'view' ? 2 : 1;
      const tail = segments.slice(2);
      return tail.length <= depth ? [`${drive}/tasks`, ...tail].join('/') : null;
    }
    case 'agents':
    case 'workflows':
      if (third !== undefined) return null;
      return second === 'workflows' ? `${drive}/workflows/view` : `${drive}/${second}`;
    case 'members':
      if (third === undefined) return `${drive}/members/all`;
      return rest.length === 0 ? `${drive}/members/${third}` : null;
    case 'settings':
      if (third === undefined) return `${drive}/settings`;
      return rest.length === 0 && DRIVE_SETTINGS_PAGES.has(third) ? `${drive}/settings/${third}` : null;
    case 'files':
      // Imago's folder browser; its path is the folders' ids.
      if (third === 'browse') return [`${drive}/files/browse`, ...rest].join('/');
      // Classic's finder reads only the first segment: the page it is focused on.
      return third === undefined ? `${drive}/files` : `${drive}/files/${third}`;
    case 'pages':
      // /dashboard/<drive>/pages/<page>: the shape invite sign-ins hand out.
      return third !== undefined && rest.length === 0 ? `${drive}/files/${third}` : null;
    default:
      if (SCREEN_TOOLS.has(second)) return third === undefined ? `${drive}/${second}/view` : null;
      // /dashboard/<drive>/<page>
      return third === undefined ? `${drive}/files/${second}` : null;
  }
}

/** The Imago path for classic /settings segments; null when there is no such page. */
function settingsRoute(segments: readonly string[]): string | null {
  if (!segments.every(isPlainSegment)) return null;
  if (segments.length === 0) return '/account';
  const page = segments.join('/');
  if (ACCOUNT_SETTINGS_PAGES.has(page)) return `/account/${page}`;
  const renamed = RENAMED_ACCOUNT_SETTINGS.get(page);
  if (renamed !== undefined) return `/account/${renamed}`;
  const isSnapshot = segments.length === 3 && segments[0] === 'backups' && segments[2] === 'snapshot';
  const isPairing = segments.length === 3 && segments[0] === 'local-envs' && segments[1] === 'connect';
  return isSnapshot || isPairing ? `/account/${page}` : null;
}

/** The Imago path for classic /orgs segments; null when there is no such page. */
function orgsRoute(segments: readonly string[]): string | null {
  if (!segments.every(isPlainSegment)) return null;
  const [org, section, page, ...rest] = segments;
  if (org === undefined) return '/account/organizations';
  if (section === undefined) return `/orgs/${org}/settings`;
  if (section === 'drives') return page === undefined ? `/orgs/${org}/drives` : null;
  if (section !== 'settings') return null;
  if (page === undefined) return `/orgs/${org}/settings`;
  return rest.length === 0 && ORG_SETTINGS_PAGES.has(page) ? `/orgs/${org}/settings/${page}` : null;
}

type ClassicArea = { readonly root: string; readonly route: (segments: readonly string[]) => string | null };

const CLASSIC_AREAS: readonly ClassicArea[] = [
  { root: CLASSIC_HOME_PATH, route: dashboardRoute },
  { root: '/settings', route: settingsRoute },
  { root: '/orgs', route: orgsRoute },
];

/** Classic pages that stand alone: nothing lives under them. */
const CLASSIC_PAGES: ReadonlyMap<string, string> = new Map([
  ['/account', '/account/profile'],
  ['/notifications', '/notifications'],
]);

/** /dashboard/<drive>/<file>/view is a route handler that serves a file's bytes, never a page. `tasks` is a tool, not a file. */
const FILE_VIEW_PATH = /^\/dashboard\/[^/]+\/(?!tasks\/)[^/]+\/view\/?$/;

/** The route of the segments, or of their nearest parent that has one. Each area maps its own root. */
function nearestRoute(area: ClassicArea, segments: readonly string[]): string {
  const route = area.route(segments);
  if (route !== null) return route;
  return segments.length === 0 ? '' : nearestRoute(area, segments.slice(0, -1));
}

/**
 * The Imago URL for any page of the classic UI, with its query string kept: its own
 * screen, or the nearest one when the path has none. Null only when the path is not a
 * classic page, so a caller never has a reason to stay on classic (IMX-4.5). The inverse
 * of Imago's `classicPathname` (apps/web/src/imago/retained-adapters/navigation.ts).
 *
 * Pure. `search` is the raw query string, with or without its leading `?`.
 * The result always starts with `/imago`, so it can never leave the origin.
 */
export function imagoPathForClassic(pathname: string, search = ''): string | null {
  const query = search.startsWith('?') ? search.slice(1) : search;
  const withQuery = (route: string, kept = query): string => `${IMAGO_BASE_PATH}${route}${kept ? `?${kept}` : ''}`;

  const path = pathname.length > 1 ? pathname.replace(/\/$/, '') : pathname;
  const page = CLASSIC_PAGES.get(path);
  if (page !== undefined) return withQuery(page);
  if (FILE_VIEW_PATH.test(pathname)) return null;
  const area = CLASSIC_AREAS.find(({ root }) => path === root || path.startsWith(`${root}/`));
  if (area === undefined) return null;

  const segments = path === area.root ? [] : path.slice(area.root.length + 1).split('/');
  const params = new URLSearchParams(query);
  if (area.root === '/settings' && segments.length === 0 && params.get('createOrg') === '1') {
    return withQuery('/account/organizations');
  }
  if (area.root !== CLASSIC_HOME_PATH) return withQuery(nearestRoute(area, segments));
  if (isComputerLink(segments, params)) return withQuery(COMPUTER_ROUTE);
  const conversation = isChatHome(segments) ? imagoConversationPath(params.get(CONVERSATION_PARAM)) : null;
  if (conversation !== null) return withQuery(conversation, isPlainId(segments[0]) ? `drive=${segments[0]}` : '');
  const route = nearestRoute(area, segments);
  if (!params.has(CONVERSATION_PARAM) || isAgentsConsole(segments)) return withQuery(route);
  for (const param of GLOBAL_CONVERSATION_PARAMS) params.delete(param);
  return withQuery(route, params.toString());
}
