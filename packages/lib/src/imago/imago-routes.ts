// Edge-safe leaf (no imports): apps/web's middleware imports it, so it must
// never pull in Node-only code.

/**
 * Imago's home, at the root of PageSpace's own origin. `/` is the marketing site's. A drive
 * lives under it (/d/<drive>/…), so no drive id can take the name of a fixed area.
 */
export const IMAGO_HOME_PATH = '/d';

/**
 * Imago's areas that belong to no drive, each at the root under its own name. The one list:
 * the routing module, the redirect map, the sign-in allow-list, the stage and web's middleware
 * matcher all go by it, and a test holds it to the route folders in apps/web/src/app/(imago).
 */
export const IMAGO_FIXED_ROUTES = ['account', 'c', 'dm', 'notifications', 'orgs', 'p'] as const;

const FIXED: ReadonlySet<string> = new Set(IMAGO_FIXED_ROUTES);

const firstSegment = (path: string): string => path.split('/', 2)[1] ?? '';

/** A rooted path on this origin; `//host` is another origin, not a path. */
const isRooted = (href: string): boolean => href.startsWith('/') && !href.startsWith('//');

/**
 * The browser address of one of Imago's own paths, query and hash kept. Imago's code writes its
 * routes without the drives' prefix: '/' is home, '/<drive>/files' a drive's files, '/dm' the
 * messages. So '/' → '/d', '/d1/files?x=1' → '/d/d1/files?x=1', '/dm' → '/dm'. Anything that is
 * not a rooted path (an absolute URL, a bare '?query' or '#hash') is returned as written.
 */
export function imagoAddress(href: string): string {
  if (!isRooted(href)) return href;
  const suffixAt = href.search(/[?#]/);
  const path = suffixAt === -1 ? href : href.slice(0, suffixAt);
  const suffix = suffixAt === -1 ? '' : href.slice(suffixAt);
  if (path === '/') return `${IMAGO_HOME_PATH}${suffix}`;
  return FIXED.has(firstSegment(path)) ? href : `${IMAGO_HOME_PATH}${href}`;
}

/**
 * The inverse: Imago's own path for a browser pathname, or null when the address is not one of
 * Imago's. /d/<fixed name> is null too: it names no drive, and reading it as the fixed area
 * would give one screen two addresses.
 */
export function imagoPathAt(pathname: string): string | null {
  if (pathname === IMAGO_HOME_PATH) return '/';
  if (!pathname.startsWith(`${IMAGO_HOME_PATH}/`)) return FIXED.has(firstSegment(pathname)) ? pathname : null;
  const path = pathname.slice(IMAGO_HOME_PATH.length);
  return isRooted(path) && !FIXED.has(firstSegment(path)) ? path : null;
}

/** Where Imago lived before it moved to the root. */
const OLD_IMAGO_PATH = '/imago';

/** Classic's signed-in home. */
export const CLASSIC_HOME_PATH = '/dashboard';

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

/** /dashboard/<name>: classic's messages, and the names they had before `dms`. */
const CLASSIC_MESSAGES: ReadonlySet<string> = new Set(['dms', 'messages', 'inbox']);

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
  (segments.length === 1 && isPlainSegment(segments[0]) && !CLASSIC_MESSAGES.has(segments[0]) && !ACCOUNT_SECTIONS.has(segments[0]));

/** Imago's own path for a conversation known only by its id, at one of its messages if given; null when that is no id. */
export const imagoConversationPath = (conversationId: string | null, messageId: string | null = null): string | null =>
  isPlainId(conversationId) ? `/c/${conversationId}${isPlainId(messageId) ? `?messageId=${messageId}` : ''}` : null;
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

/**
 * `/dashboard/tasks?driveId=<id>` and `/dashboard/channels?driveId=<id>`: how classic named one
 * drive's tasks and channels before they had an address of their own.
 */
const DRIVE_PARAM = 'driveId';
const isOldDriveSection = (segments: readonly string[], params: URLSearchParams): boolean =>
  segments.length === 1 && (segments[0] === 'tasks' || segments[0] === 'channels') && isPlainId(params.get(DRIVE_PARAM));

const isPlainSegment = (segment: string): boolean =>
  segment.length > 0 && segment !== '.' && segment !== '..';

/** Imago's own path for classic /dashboard segments; null when there is no such page. */
function dashboardRoute(segments: readonly string[]): string | null {
  if (!segments.every(isPlainSegment)) return null;
  const [first, second, third, ...rest] = segments;
  if (first === undefined) return '';

  if (first === 'dms' || first === 'messages') {
    if (third !== undefined) return null;
    return second === undefined ? '/dm' : `/dm/${second}`;
  }
  if (first === 'inbox') {
    if (second === undefined) return '/dm';
    if (second === 'new') return third === undefined ? '/dm/new' : null;
    if (third === undefined || rest.length > 0) return null;
    return second === 'channel' ? `/p/${third}` : second === 'dm' ? `/dm/${third}` : null;
  }
  if (first === 'channels' && second !== undefined) {
    return third === undefined ? `/p/${second}` : null;
  }
  const accountSection = ACCOUNT_SECTIONS.get(first);
  if (accountSection !== undefined) {
    return second === undefined ? `/account/${accountSection}` : null;
  }

  // Everything else is a drive: /dashboard/<driveId>/… A fixed area's name is no drive's id.
  if (FIXED.has(first)) return null;
  const drive = `/${first}`;
  if (second === undefined) return drive;
  switch (second) {
    case 'inbox':
      return third === undefined ? `${drive}/messages` : null;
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

/** Imago's own path for classic /settings segments; null when there is no such page. */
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

/** Imago's own path for /orgs segments; null when there is no such page. Classic had the same addresses. */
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

/** /dashboard/<drive>/<file>/view is a route handler that serves a file's bytes, never a page. `tasks` is a tool, not a file. */
const FILE_VIEW_PATH = /^\/dashboard\/[^/]+\/(?!tasks\/)[^/]+\/view\/?$/;

/** The route of the segments, or of their nearest parent that has one. Each area maps its own root. */
function nearestRoute(area: ClassicArea, segments: readonly string[]): string {
  const route = area.route(segments);
  if (route !== null) return route;
  return segments.length === 0 ? '' : nearestRoute(area, segments.slice(0, -1));
}

/** The path without empty or dot segments, so nothing built from it can start with `//`. */
const plainSegments = (path: string): readonly string[] => path.split('/').filter(isPlainSegment);

/**
 * Where an address that has moved is now, with its query string kept: the one map for /imago,
 * /dashboard, /settings and the /orgs addresses that have no page. The screen's own address, or
 * the nearest one when it has none, in a single step: the answer is never itself an address
 * that has moved. Null when the address has not moved, so a caller can redirect whenever it
 * gets an answer. The inverse of Imago's `classicPathname`
 * (apps/web/src/imago/retained-adapters/navigation.ts).
 *
 * Pure. `search` is the raw query string, with or without its leading `?`. The result always
 * starts with /d or a fixed area, so it can never leave the origin.
 */
export function movedAddress(pathname: string, search = ''): string | null {
  const query = search.startsWith('?') ? search.slice(1) : search;
  const withQuery = (path: string, kept = query): string => `${imagoAddress(path || '/')}${kept ? `?${kept}` : ''}`;

  if (pathname === OLD_IMAGO_PATH || pathname.startsWith(`${OLD_IMAGO_PATH}/`)) {
    const path = `/${plainSegments(pathname.slice(OLD_IMAGO_PATH.length)).join('/')}`;
    return movedAddress(path, query) ?? withQuery(path);
  }

  const path = pathname.length > 1 ? pathname.replace(/\/$/, '') : pathname;
  if (FILE_VIEW_PATH.test(pathname)) return null;
  const area = CLASSIC_AREAS.find(({ root }) => path === root || path.startsWith(`${root}/`));
  if (area === undefined) return null;

  const segments = path === area.root ? [] : path.slice(area.root.length + 1).split('/');
  if (area.root === '/orgs') {
    const route = nearestRoute(area, segments);
    return route === path ? null : withQuery(route);
  }
  const params = new URLSearchParams(query);
  if (area.root === '/settings') {
    const opensOrganizations = segments.length === 0 && params.get('createOrg') === '1';
    return withQuery(opensOrganizations ? '/account/organizations' : nearestRoute(area, segments));
  }
  if (isComputerLink(segments, params)) return withQuery(COMPUTER_ROUTE);
  if (isOldDriveSection(segments, params)) {
    const drive = params.get(DRIVE_PARAM);
    params.delete(DRIVE_PARAM);
    return movedAddress(`${CLASSIC_HOME_PATH}/${drive}/${segments[0]}`, params.toString());
  }
  const conversation = isChatHome(segments) ? imagoConversationPath(params.get(CONVERSATION_PARAM)) : null;
  if (conversation !== null) {
    // `auth=success` marks a sign-in's return, which iOS leaves in the browser at every redirect.
    const messageId = params.get('messageId');
    const kept = [isPlainId(segments[0]) ? `drive=${segments[0]}` : '', isPlainId(messageId) ? `messageId=${messageId}` : '', params.get('auth') === 'success' ? 'auth=success' : ''];
    return withQuery(conversation, kept.filter(Boolean).join('&'));
  }
  const route = nearestRoute(area, segments);
  if (!params.has(CONVERSATION_PARAM) || isAgentsConsole(segments)) return withQuery(route);
  for (const param of GLOBAL_CONVERSATION_PARAMS) params.delete(param);
  return withQuery(route, params.toString());
}
