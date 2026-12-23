import type { LegacyNotification } from '@pagespace/lib/notifications/types';
import { screenFor, type PushDestination } from '@/imago/lib/native/push/push-destination';

/** A notification as the store keeps it: the API's row plus its rendered copy. */
export type StoredNotification = LegacyNotification & { title: string; message: string };

/** "CONNECTION_REQUEST" → "connection request", as the filter chips read. */
export const formatTypeLabel = (type: string): string => type.replace(/_/g, ' ').toLowerCase();

/** Midnight of the day `date` falls on, in local time. */
const startOfDay = (date: Date): Date => new Date(date.getFullYear(), date.getMonth(), date.getDate());

const daysBefore = (date: Date, days: number): Date => {
  const copy = new Date(date);
  copy.setDate(copy.getDate() - days);
  return copy;
};

/**
 * The bell's groups (C-Shell-Notifications): Today, Yesterday, then Older for everything
 * before yesterday. Empty groups are dropped, and order within a group is the store's.
 */
export const groupForBell = (
  notifications: readonly StoredNotification[],
  now: Date = new Date(),
): ReadonlyArray<readonly [string, StoredNotification[]]> => {
  const today = startOfDay(now);
  const yesterday = daysBefore(today, 1);
  const groups: Record<'Today' | 'Yesterday' | 'Older', StoredNotification[]> = {
    Today: [],
    Yesterday: [],
    Older: [],
  };
  for (const notification of notifications) {
    const at = new Date(notification.createdAt);
    if (at >= today) groups.Today.push(notification);
    else if (at >= yesterday) groups.Yesterday.push(notification);
    else groups.Older.push(notification);
  }
  return Object.entries(groups).filter(([, items]) => items.length > 0);
};

/**
 * The page's groups (C-Notifications): Today, Yesterday, This Week, This Month, then Older.
 */
export const groupForPage = (
  notifications: readonly StoredNotification[],
  now: Date = new Date(),
): ReadonlyArray<readonly [string, StoredNotification[]]> => {
  const today = startOfDay(now);
  const yesterday = daysBefore(today, 1);
  const weekAgo = daysBefore(today, 7);
  const monthAgo = new Date(today);
  monthAgo.setMonth(monthAgo.getMonth() - 1);
  const groups: Record<'Today' | 'Yesterday' | 'This Week' | 'This Month' | 'Older', StoredNotification[]> = {
    Today: [],
    Yesterday: [],
    'This Week': [],
    'This Month': [],
    Older: [],
  };
  for (const notification of notifications) {
    const at = new Date(notification.createdAt);
    if (at >= today) groups.Today.push(notification);
    else if (at >= yesterday) groups.Yesterday.push(notification);
    else if (at >= weekAgo) groups['This Week'].push(notification);
    else if (at >= monthAgo) groups['This Month'].push(notification);
    else groups.Older.push(notification);
  }
  return Object.entries(groups).filter(([, items]) => items.length > 0);
};

/** Where a row opens, or null when it names nothing to open. */
export const notificationDestination = ({ metadata, pageId, driveId, drive, type }: StoredNotification): PushDestination | null =>
  screenFor({ ...metadata, ...(pageId && { pageId }), ...((driveId ?? drive?.id) && { driveId: driveId ?? drive?.id }), type });
