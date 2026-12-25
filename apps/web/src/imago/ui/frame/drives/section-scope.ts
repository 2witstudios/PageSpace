import { IMAGO_FIXED_ROUTES } from '@pagespace/lib/imago/imago-routes';
import { INVITE_ERROR_PARAM } from '@/lib/auth/invite-error';
import type { Section, Stage } from '../stage/stage';

const scopedSections = ['chat', 'files', 'messages', 'tasks', 'calendar', 'agents', 'activity'] as const;

export type ScopedSection = (typeof scopedSections)[number];

export const hasScope = (section: Section): section is ScopedSection =>
  (scopedSections as readonly Section[]).includes(section);

export const ALL_DRIVES_SCOPE = 'all';
export const SCOPE_PARAM = 'scope';
/** The chat address that shows the list of chats on a phone; wider, the list is already beside the chat. */
export const LIST_PARAM = 'list';
export const CHATS_LIST = 'chats';
export const CLOSE_PAGE_INTENT = '_imagoClose';

/** A route can name an object in one drive while the sidebar browses across drives. */
export const scopeDriveOf = (stage: Stage): string | null =>
  stage.scopeDriveId === undefined ? stage.driveId : stage.scopeDriveId;

export const addressWithSearch = (pathname: string, search: string): string => {
  // One-time markers (Close Page's, and why an invite failed) never belong to a saved tab address or scope.
  const params = new URLSearchParams(search);
  params.delete(CLOSE_PAGE_INTENT);
  params.delete(INVITE_ERROR_PARAM);
  const query = params.toString();
  return query === '' ? pathname : `${pathname}?${query}`;
};

const withParam = (href: string, name: string, value: string): string => {
  const [address, hash] = href.split(/#(.*)/s, 2);
  const at = address.indexOf('?');
  const pathname = at === -1 ? address : address.slice(0, at);
  const params = new URLSearchParams(at === -1 ? '' : address.slice(at + 1));
  params.set(name, value);
  return addressWithSearch(pathname, params.toString()) + (hash === undefined ? '' : `#${hash}`);
};

/** The drive a path belongs to, as the path writes it; null for the places outside every drive (DMs, the account, a page link). */
const pathDriveOf = (href: string): string | null => {
  const first = href.split(/[/?#]/, 2)[1] ?? '';
  return first === '' || (IMAGO_FIXED_ROUTES as readonly string[]).includes(first) ? null : first;
};

const DRIVE_SCOPE = 'drive:';

/** The drive choice a `scope` names: null for All drives, undefined when it names none. */
export const scopeNamed = (scope: string | null): string | null | undefined => {
  if (scope === ALL_DRIVES_SCOPE) return null;
  return scope !== null && /^drive:[A-Za-z0-9_-]{1,128}$/.test(scope) ? scope.slice(DRIVE_SCOPE.length) : undefined;
};

const namedScope = (driveId: string | null): string => (driveId === null ? ALL_DRIVES_SCOPE : `${DRIVE_SCOPE}${driveId}`);

const withoutParam = (href: string, name: string): string => {
  const [, pathname = '', query = '', hash = ''] = /^([^?#]*)(?:\?([^#]*))?(#.*)?$/.exec(href) ?? [];
  const params = new URLSearchParams(query);
  params.delete(name);
  const rest = params.toString();
  return `${pathname}${rest === '' ? '' : `?${rest}`}${hash}`;
};

/** Imago's own places; home (`/`) decides its own choice, and other sites have none. */
const holdsScope = (href: string): boolean => /^\/[^/?#]/.test(href);

/**
 * An address with the viewer's drive choice (null for All drives) on it. A drive's plain address
 * already means that drive, and one outside every drive All drives, so those are left plain.
 */
export const withScope = (href: string, driveId: string | null): string => {
  if (!holdsScope(href)) return href;
  if (pathDriveOf(href) !== (driveId === null ? null : encodeURIComponent(driveId))) return withParam(href, SCOPE_PARAM, namedScope(driveId));
  return href.includes(`${SCOPE_PARAM}=`) ? withoutParam(href, SCOPE_PARAM) : href;
};

/**
 * Where an in-app link goes: opening something keeps the viewer's drive choice, unless the address
 * names one itself (the drive picker's do). Undefined: no choice to keep.
 */
export const carryScope = (href: string, current: string | null | undefined): string => {
  if (current === undefined || !holdsScope(href)) return href;
  const named = scopeNamed(new URLSearchParams(/\?([^#]*)/.exec(href)?.[1]).get(SCOPE_PARAM));
  return withScope(href, named === undefined ? current : named);
};

/** An address that makes `driveId` the viewer's choice when it is followed. */
export const chooseDrive = (href: string, driveId: string): string => withParam(href, SCOPE_PARAM, namedScope(driveId));

export const withAllDrives = (href: string, allDrives: boolean): string =>
  allDrives ? withParam(href, SCOPE_PARAM, ALL_DRIVES_SCOPE) : href;

export const withChatsList = (href: string): string => withParam(href, LIST_PARAM, CHATS_LIST);

/** DMs have no owning drive. Keep an explicitly selected sidebar drive on their user-level URLs. */
export const withDmScope = withScope;
