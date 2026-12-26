"use client";

import { useParams, usePathname } from '@/imago/retained-adapters/navigation';

/**
 * Hook to detect if we're on the dashboard or drive root.
 *
 * isDashboardContext = true ONLY at:
 * - /dashboard (main dashboard)
 * - /dashboard/[driveId] (drive root, no sub-route)
 *
 * All other routes (pages, full-page routes, settings, notifications, etc.)
 * return isDashboardContext = false.
 */
export function useDashboardContext() {
  const params = useParams();
  const pathname = usePathname();

  // Normalize pathname to strip any trailing slash for consistent matching
  const normalizedPath = pathname?.replace(/\/$/, '') || '';

  // params.driveId distinguishes /dashboard/[driveId] from static routes like /dashboard/calendar
  const isDashboardContext =
    normalizedPath === '/dashboard' ||
    (!!params.driveId && !params.pageId && /^\/dashboard\/[^/]+$/.test(normalizedPath));

  return { isDashboardContext };
}
