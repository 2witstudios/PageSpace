import type { IconName } from '../../components/icon/icon-names';
import { activeRailItem, moreItems, railHref, railItems, secondaryItems, sectionCounts, settingsItem, unreadName } from '../rail/rail-items';
import { stageFor, type Section, type Stage } from '../stage/stage';

/** The drawer's section rows: the spine's sections, then Calendar and Console. */
const drawerSections = ['chat', 'files', 'messages', 'tasks', 'calendar', 'agents'] as const satisfies readonly Section[];

export type DrawerSection = (typeof drawerSections)[number];

const isDrawerSection = (id: string): id is DrawerSection => (drawerSections as readonly string[]).includes(id);

export type DrawerRow = {
  readonly id: DrawerSection;
  readonly icon: IconName;
  readonly label: string;
  /** The section's landing route in the drawer's drive, basePath-relative; null with no drive. */
  readonly href: string | null;
  /** Drawn as the marker-blue count above zero. */
  readonly count: number;
  /** The accessible name: "Messages, 8 unread" when there are any. */
  readonly name: string;
  /** Its list is the one under the rows. */
  readonly selected: boolean;
};

/** What each section counts, from apps/web's /api/sidebar/badges body; Home and Console count nothing. */
export type DrawerCounts = Readonly<Partial<Record<DrawerSection, number>>>;

export const drawerCounts: (badges: unknown) => DrawerCounts = sectionCounts;

/**
 * The section the drawer opens on: the URL's. DMs are Messages'; the account, the
 * notifications, Drive settings and the housekeeping tools have no row, so Home stands in.
 */
export const drawerSectionFor = (stage: Stage): DrawerSection => {
  const id = activeRailItem(stage);
  return id !== null && isDrawerSection(id) ? id : 'chat';
};

/**
 * The spine laid sideways: `railItems` then `secondaryItems`, as data, each with its count and
 * whether its list is the one shown.
 */
export const drawerRows = (driveId: string | null, selected: DrawerSection, counts: DrawerCounts, stage?: Stage): readonly DrawerRow[] =>
  [...railItems(driveId), ...secondaryItems(driveId)].flatMap((entry): DrawerRow[] => {
    if (!isDrawerSection(entry.id)) return [];
    const count = counts[entry.id] ?? 0;
    return [
      {
        id: entry.id,
        icon: entry.icon,
        label: entry.label,
        href: stage === undefined ? entry.href : railHref(entry.href, stage, entry.id),
        count,
        name: unreadName(entry.label, count),
        selected: entry.id === selected,
      },
    ];
  });

/** What a tap on a section row does. */
export type DrawerTap =
  /** Another section: its list swaps in under the rows; the URL and the drawer stay. */
  | { readonly kind: 'select'; readonly section: DrawerSection }
  /** The selected section again: its landing route opens and the drawer closes. */
  | { readonly kind: 'navigate'; readonly href: string }
  /** No drive to link into: the row is disabled. */
  | { readonly kind: 'none' };

export const drawerTap = (row: DrawerRow): DrawerTap =>
  row.href === null ? { kind: 'none' } : row.selected ? { kind: 'navigate', href: row.href } : { kind: 'select', section: row.id };

/**
 * The list under the rows is the section's left pane. The URL's own section keeps the route's
 * stage, so its open page or conversation stays marked; another section shows as its row's
 * landing route does, in the drawer's drive.
 */
export const drawerStageFor = (stage: Stage, section: DrawerSection, driveId: string | null): Stage => {
  if (stage.section === section) return stage;
  const landing = [...railItems(driveId), ...secondaryItems(driveId)].find((entry) => entry.id === section)?.href ?? null;
  return landing === null ? { driveId, section, list: 'list', object: null } : stageFor(railHref(landing, stage, section) ?? landing);
};

/** Behind the footer's Drive settings: the settings, then the housekeeping tools the bar used to hide in More. */
export type DrawerLink = { readonly id: string; readonly icon: IconName; readonly label: string; readonly href: string | null };

export const drawerHousekeeping = (driveId: string | null, stage?: Stage): readonly DrawerLink[] =>
  [settingsItem(driveId), ...moreItems(driveId)].map((item) => ({ ...item, href: stage === undefined ? item.href : railHref(item.href, stage, item.id) }));

/**
 * Everything the drawer counts, for the dot on Open sidebar: its sections' counts and the
 * notifications, each already a count (rail-items and notification-count drop anything else).
 */
export const drawerUnread = (counts: DrawerCounts, notifications: number): number =>
  Object.values(counts).reduce((total: number, value) => total + (value ?? 0), notifications);

/** Open sidebar's accessible name: "Open sidebar, 8 unread" when there is anything unread. */
export const openSidebarName = (unread: number): string => unreadName('Open sidebar', unread);
