'use client';

import { useCallback } from 'react';
import { useRouter } from '@/imago/routing/navigation';
import { useRouteAddress } from '@/imago/ui/frame/drives/use-section-scope';
import { scopeDriveOf, withAllDrives } from '@/imago/ui/frame/drives/section-scope';
import { stageFor } from '@/imago/ui/frame/stage/stage';
import { fileHref } from '@/imago/ui/files/create-file/create-file';

/**
 * Hook for navigating to pages that works correctly in both web and Electron.
 *
 * In web, `/p/${pageId}` routes use server-side redirects with cookie-based auth.
 * In Electron, auth is stored in secure storage (not cookies), so we need to
 * resolve the driveId client-side before navigating to `/dashboard/${driveId}/${pageId}`.
 */
export function usePageNavigation() {
  const router = useRouter();
  const allDrives = scopeDriveOf(stageFor(useRouteAddress())) === null;

  /**
   * Navigate to a page. If driveId is provided, navigates directly.
   * If not, falls back to `/p/${pageId}` on web or fetches driveId on Electron.
   */
  const navigateToPage = useCallback(async (pageId: string, driveId?: string) => {
    // If we have driveId, navigate directly
    if (driveId) {
      router.push(withAllDrives(fileHref(driveId, pageId), allDrives));
      return;
    }

    // Electron: fetch the driveId from API using fetchWithAuth (includes bearer token)
    try {
      const { fetchWithAuth } = await import('@/imago/retained/lib/auth/auth-fetch');
      const response = await fetchWithAuth(`/api/pages/${pageId}`);

      if (!response.ok) {
        // If we can't fetch the page, log warning but don't navigate to /p/
        // which would trigger logout. Instead, show an error or do nothing.
        console.warn('[usePageNavigation] Failed to fetch page info:', response.status);
        return;
      }

      const page = await response.json();

      if (page.driveId) {
        router.push(withAllDrives(fileHref(page.driveId, pageId), allDrives));
      } else {
        console.warn('[usePageNavigation] Page has no driveId');
      }
    } catch (error) {
      console.error('[usePageNavigation] Error fetching page info:', error);
      // Don't navigate to /p/ on error - it would trigger logout in Electron
    }
  }, [allDrives, router]);

  return { navigateToPage };
}
