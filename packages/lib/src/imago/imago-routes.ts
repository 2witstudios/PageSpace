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
 * tenants run the same web image as cloud but serve no Imago (DEC-X3), so only
 * the process environment can say whether /imago exists here. The default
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

/**
 * Drive settings pages Imago has. Classic's list of all a drive's environments
 * (settings/environments) has none yet; a link to one computer in it does
 * ({@link COMPUTER_PARAM}).
 */
const DRIVE_SETTINGS_PAGES: ReadonlySet<string> = new Set([
  'backups', 'commands', 'context', 'danger', 'domains', 'general', 'integrations', 'roles', 'wallet',
]);

/**
 * Query parameters only classic can act on, so a URL carrying one stays on classic:
 *  - `desktopExchange`: a desktop magic-link sign-in finishing in the system browser.
 *    Classic's dashboard layout hands the code to the desktop app (useDesktopExchangeHandler);
 *    nothing in Imago reads it, so forwarding it would leave the desktop app signed out.
 *  - `reauthenticate`: the emailed step-up link (REAUTH_RETURN_PATH). Imago's index drops
 *    the query on its way to Home, so the grant would never be posted.
 */
const CLASSIC_ONLY_PARAMS: readonly string[] = ['desktopExchange', 'reauthenticate'];

/**
 * `c` names a conversation. On the Agents console (/dashboard/agents and
 * /dashboard/<drive>/agents) Imago opens it too; anywhere else it is a Global
 * Assistant conversation, which has no home in Imago (agentMessagePath).
 */
const CONVERSATION_PARAM = 'c';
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

/** The Imago path, basePath-relative, for classic /dashboard segments; null when Imago has no such screen. */
function imagoRouteFor(segments: readonly string[]): string | null {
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
      return third === undefined ? `${drive}/messages` : null;
    case 'tasks':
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

/**
 * The Imago URL for a classic /dashboard URL, with its query string kept, or
 * null when the path is not under /dashboard or Imago has no equivalent screen
 * (then the classic URL is the right one to open). The inverse of Imago's
 * `classicPathname` (apps/web/src/imago/retained-adapters/navigation.ts).
 *
 * Pure. `search` is the raw query string, with or without its leading `?`.
 * The result always starts with `/imago`, so it can never leave the origin.
 */
export function imagoPathForClassic(pathname: string, search = ''): string | null {
  if (pathname !== CLASSIC_HOME_PATH && !pathname.startsWith(`${CLASSIC_HOME_PATH}/`)) return null;
  const query = search.startsWith('?') ? search.slice(1) : search;
  const params = new URLSearchParams(query);
  if (CLASSIC_ONLY_PARAMS.some((param) => params.has(param))) return null;

  const rest = pathname.slice(CLASSIC_HOME_PATH.length).replace(/\/$/, '');
  const segments = rest === '' ? [] : rest.slice(1).split('/');
  if (params.has(CONVERSATION_PARAM) && !isAgentsConsole(segments)) return null;
  const route = isComputerLink(segments, params) ? COMPUTER_ROUTE : imagoRouteFor(segments);
  if (route === null) return null;
  return `${IMAGO_BASE_PATH}${route}${query ? `?${query}` : ''}`;
}
