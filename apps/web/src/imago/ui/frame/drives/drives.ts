import { chooseDrive, scopeDriveOf, withChatsList, withScope } from './section-scope';
import type { Stage } from '../stage/stage';

/** apps/web's drive list (apps/web/src/app/api/drives/route.ts): the drives the viewer can reach. */
export const DRIVES = '/api/drives';

export type DriveKind = 'HOME' | 'STANDARD';

/** What the shell needs of a drive. Names are only ever the API's own. */
export type DriveSummary = {
  readonly id: string;
  readonly name: string;
  readonly kind: DriveKind;
  /** When the viewer last opened the drive (the API's own timestamp), null when never. */
  readonly lastAccessedAt?: string | null;
  /** The drive's own image (its PageSpace avatar route), null without one. */
  readonly avatarUrl?: string | null;
  /** The mark palette key its initial sits on, null for the default tile. */
  readonly color?: string | null;
  /** The owning org, whose avatar stands in for a drive with no mark of its own; null when personal. */
  readonly orgId?: string | null;
  /** The viewer owns or administers it (IMX-6.2): only they rename, configure or trash it. */
  readonly canManage?: true;
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null;

const summaryOf = (entry: unknown): DriveSummary | null => {
  if (!isRecord(entry) || entry.isTrashed === true) return null;
  const { id, name, kind, lastAccessedAt, avatarUrl, color, orgId, isOwned, role } = entry;
  if (typeof id !== 'string' || id === '' || typeof name !== 'string') return null;
  if (kind !== 'HOME' && kind !== 'STANDARD') return null;
  return {
    id,
    name,
    kind,
    lastAccessedAt: typeof lastAccessedAt === 'string' ? lastAccessedAt : null,
    avatarUrl: typeof avatarUrl === 'string' ? avatarUrl : null,
    color: typeof color === 'string' ? color : null,
    orgId: typeof orgId === 'string' ? orgId : null,
    ...(isOwned === true || role === 'OWNER' || role === 'ADMIN' ? { canManage: true as const } : {}),
  };
};

const byName = (a: DriveSummary, b: DriveSummary): number =>
  a.name.toLowerCase().localeCompare(b.name.toLowerCase());

/**
 * The viewer's drives from a /api/drives body: the viewer's Home drive first,
 * then the rest by name as classic's picker lists them. Anything malformed or
 * trashed is dropped rather than shown with a made-up name; a body that is not
 * a list (nothing loaded yet, an error body) is no list at all.
 */
export const drivesFrom = (body: unknown, homeDriveId: string | null): readonly DriveSummary[] | null => {
  if (!Array.isArray(body)) return null;
  const drives = body.map(summaryOf).filter((drive): drive is DriveSummary => drive !== null);
  const home = drives.filter((drive) => drive.id === homeDriveId);
  const rest = drives.filter((drive) => drive.id !== homeDriveId).sort(byName);
  return [...home, ...rest];
};

/**
 * Where picking another drive goes: the same section in that drive. An open
 * object (a page, a channel, a DM) belongs to the drive it was opened in, so
 * the switch lands on the section's list; DMs belong to Messages, and the
 * account to no section, so it opens the drive's chat.
 */
export const switchDriveHref = (stage: Stage, driveId: string): string => {
  const drive = `/${encodeURIComponent(driveId)}`;
  switch (stage.section) {
    case 'files':
    case 'messages':
    case 'tasks':
    case 'settings':
    case 'agents':
    case 'workflows':
    case 'activity':
    case 'members':
    case 'trash':
      return `${drive}/${stage.section}`;
    case 'calendar':
      return `${drive}/calendar/view`;
    case 'chat':
      // On a phone's list of chats the switch keeps the list.
      return stage.chats === true ? withChatsList(drive) : drive;
    case 'account':
    case 'notifications':
      return drive;
  }
};

export const switchScopeHref = (stage: Stage, driveId: string | null, homeDriveId: string | null): string => {
  if (driveId !== null) return chooseDrive(switchDriveHref(stage, driveId), driveId);
  // A one-drive place stays on the drive it shows.
  const anchor = isOneDrive(stage) ? stage.driveId : homeDriveId ?? stage.driveId;
  return anchor === null ? '/' : withScope(switchDriveHref(stage, anchor), null);
};

/** The places that show one drive whatever is chosen, each with a drive picker of its own. */
export const isOneDrive = ({ section }: Stage): boolean =>
  section === 'settings' || section === 'members' || section === 'workflows' || section === 'trash';

/** The drive to go back to from All drives: the one last chosen, else the one opened most recently, else the first (Home). */
export const lastDriveOf = (drives: readonly DriveSummary[], lastId: string | null): string | null => {
  if (lastId !== null && drives.some((drive) => drive.id === lastId)) return lastId;
  const opened = (drive: DriveSummary): number => Date.parse(drive.lastAccessedAt ?? '') || 0;
  return drives.reduce<DriveSummary | null>((best, drive) => (best === null || opened(drive) > opened(best) ? drive : best), null)?.id ?? null;
};

/**
 * Whether the URL's drive is one the API listed. `missing` is the API's own
 * answer (it lists every drive the viewer can reach), never a guess made
 * before the list arrives.
 */
export type DriveStatus = 'none' | 'unknown' | 'listed' | 'missing';

export const driveStatus = (drives: readonly DriveSummary[] | null, driveId: string | null): DriveStatus => {
  if (driveId === null) return 'none';
  if (drives === null) return 'unknown';
  return drives.some((drive) => drive.id === driveId) ? 'listed' : 'missing';
};

/** A choice of a drive the viewer cannot reach (gone, or not theirs) is no choice: All drives. */
export const listedScope = (stage: Stage, drives: readonly DriveSummary[] | null): Stage => {
  const scope = scopeDriveOf(stage);
  return scope === null || scope === stage.driveId || driveStatus(drives, scope) === 'listed' ? stage : { ...stage, scopeDriveId: null };
};
