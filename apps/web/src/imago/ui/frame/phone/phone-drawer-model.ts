import type { IconName } from '../../components/icon/icon-names';
import { activeRailItem, driveHomeHref, moreItems, railHref, railItems, secondaryItems, sectionCounts, settingsItem, unreadName } from '../rail/rail-items';
import { withChatsList } from '../drives/section-scope';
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
  /** The URL is in this section, so its list is the one under the rows. */
  readonly selected: boolean;
  /** Chat only: the list of chats, behind its own button; the row itself opens the chat. */
  readonly history?: { readonly href: string; readonly current: boolean };
};

/** What each section counts, from apps/web's /api/sidebar/badges body; Home and Console count nothing. */
export type DrawerCounts = Readonly<Partial<Record<DrawerSection, number>>>;

export const drawerCounts: (badges: unknown) => DrawerCounts = sectionCounts;

/**
 * The section the URL is in; DMs are Messages'. Null on the account, the notifications, Drive
 * settings and the housekeeping tools, which have no row.
 */
export const drawerSectionFor = (stage: Stage): DrawerSection | null => {
  const id = activeRailItem(stage);
  return id !== null && isDrawerSection(id) ? id : null;
};

/**
 * The spine laid sideways: `railItems` then `secondaryItems`, as data, each with its count and
 * whether the URL is in it. A row is a link, like the rail's tile: the middle follows the tap.
 */
export const drawerRows = (driveId: string | null, selected: DrawerSection | null, counts: DrawerCounts, stage?: Stage): readonly DrawerRow[] =>
  [...railItems(driveId), ...secondaryItems(driveId)].flatMap((entry): DrawerRow[] => {
    if (!isDrawerSection(entry.id)) return [];
    const count = counts[entry.id] ?? 0;
    const href = stage === undefined ? entry.href : railHref(entry.href, stage, entry.id);
    return [
      {
        id: entry.id,
        icon: entry.icon,
        label: entry.label,
        href,
        count,
        name: unreadName(entry.label, count),
        selected: entry.id === selected,
        ...(entry.id === 'chat' && href !== null ? { history: { href: withChatsList(href), current: stage?.chats === true } } : {}),
      },
    ];
  });

/**
 * The stage whose left pane is the list under the rows: the route's own, so what is open stays
 * marked. A stage with no row lists the drive's recent chats.
 */
export const drawerListStage = (stage: Stage, driveId: string | null): Stage => {
  if (drawerSectionFor(stage) !== null) return stage;
  const landing = railHref(driveHomeHref(driveId), stage, 'chat');
  return landing === null ? { driveId, section: 'chat', list: 'list', object: null } : stageFor(landing);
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
