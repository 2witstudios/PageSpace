import type { Section, Stage } from '../stage/stage';

const scopedSections = ['chat', 'files', 'messages', 'tasks', 'calendar', 'agents', 'activity'] as const;

export type ScopedSection = (typeof scopedSections)[number];

export const hasScope = (section: Section): section is ScopedSection =>
  (scopedSections as readonly Section[]).includes(section);

export const ALL_DRIVES_SCOPE = 'all';
export const SCOPE_PARAM = 'scope';
export const CLOSE_PAGE_INTENT = '_imagoClose';

/** A route can name an object in one drive while the sidebar browses across drives. */
export const scopeDriveOf = (stage: Stage): string | null =>
  stage.scopeDriveId === undefined ? stage.driveId : stage.scopeDriveId;

export const addressWithSearch = (pathname: string, search: string): string => {
  // Close Page's one-time marker never belongs to the browser's saved tab address or scope.
  const params = new URLSearchParams(search);
  params.delete(CLOSE_PAGE_INTENT);
  const query = params.toString();
  return query === '' ? pathname : `${pathname}?${query}`;
};

const withScope = (href: string, scope: string): string => {
  const [address, hash] = href.split(/#(.*)/s, 2);
  const at = address.indexOf('?');
  const pathname = at === -1 ? address : address.slice(0, at);
  const params = new URLSearchParams(at === -1 ? '' : address.slice(at + 1));
  params.set(SCOPE_PARAM, scope);
  return addressWithSearch(pathname, params.toString()) + (hash === undefined ? '' : `#${hash}`);
};

export const withAllDrives = (href: string, allDrives: boolean): string =>
  allDrives ? withScope(href, ALL_DRIVES_SCOPE) : href;

/** DMs have no owning drive. Keep an explicitly selected sidebar drive on their user-level URLs. */
export const withDmScope = (href: string, driveId: string | null): string =>
  driveId === null ? href : withScope(href, `drive:${driveId}`);
