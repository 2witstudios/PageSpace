"use client";

import { useEffect } from 'react';
import { useParams } from '@/imago/retained-adapters/navigation';
import { toast } from 'sonner';
import { Home, FileQuestion } from 'lucide-react';
import { patch } from '@/lib/auth/auth-fetch';
import { Button } from '@/components/ui/button';
import { useDriveStore } from '@/hooks/useDrive';
import { usePublishStatusStore } from '@/stores/usePublishStatusStore';

interface CanvasHomePageSettingsSectionProps {
  pageId: string;
}

/**
 * Front / 404 page category: lets this page be assigned as the front page or
 * the default 404 page of the drive's published site. Reuses the exact same
 * `patch('/api/drives/:driveId', { homePageId | notFoundPageId })` +
 * `useDriveStore().updateDrive` calls already used by the sidebar's "Set as
 * site front page" context-menu action and the domains settings page's 404-page
 * picker, rather than inventing a new mechanism.
 */
export function CanvasHomePageSettingsSection({ pageId }: CanvasHomePageSettingsSectionProps) {
  const params = useParams<{ driveId?: string }>();
  const driveId = params?.driveId;

  const fetchDrives = useDriveStore((state) => state.fetchDrives);
  const updateDriveInStore = useDriveStore((state) => state.updateDrive);
  const drive = useDriveStore((state) => state.drives.find((d) => d.id === driveId));

  useEffect(() => {
    fetchDrives();
  }, [fetchDrives]);

  const canManageDrive = !!drive && (drive.isOwned || drive.role === 'ADMIN');
  const isHomePage = drive?.homePageId === pageId;
  const isNotFoundPage = drive?.notFoundPageId === pageId;

  const handleHomeToggle = async () => {
    if (!driveId) return;
    const next = isHomePage ? null : pageId;
    const toastId = toast.loading(next ? 'Setting front page…' : 'Removing front page…');
    try {
      await patch(`/api/drives/${driveId}`, { homePageId: next });
      updateDriveInStore(driveId, { homePageId: next });
      // The page's published URL depends on whether it's the drive's home
      // page (served at the root vs its slug — see the publish GET route),
      // so the header's cached PublishControls status is now stale: refetch
      // rather than leaving it showing (and letting Copy link copy) a URL
      // that no longer matches what's actually being served. `force: true`
      // because another consumer's mount-time fetch may still be in flight
      // (reading the row from before this mutation) — reusing it here would
      // apply that stale read once it resolves instead of a fresh one.
      usePublishStatusStore.getState().fetchStatus(pageId, { force: true });
      toast.success(next ? 'Site front page set.' : 'Site front page removed.', { id: toastId });
    } catch {
      toast.error('Error updating the site front page.', { id: toastId });
    }
  };

  const handleNotFoundToggle = async () => {
    if (!driveId) return;
    const next = isNotFoundPage ? null : pageId;
    const toastId = toast.loading(next ? 'Setting 404 page…' : 'Removing 404 page…');
    try {
      await patch(`/api/drives/${driveId}`, { notFoundPageId: next });
      updateDriveInStore(driveId, { notFoundPageId: next });
      toast.success(next ? '404 page set.' : '404 page removed.', { id: toastId });
    } catch {
      toast.error('Error updating 404 page.', { id: toastId });
    }
  };

  /** Choosing the page again puts its current content on the site. */
  const handleNotFoundUpdate = async () => {
    if (!driveId) return;
    const toastId = toast.loading('Updating 404 page…');
    try {
      await patch(`/api/drives/${driveId}`, { notFoundPageId: pageId });
      toast.success('404 page updated.', { id: toastId });
    } catch {
      toast.error('Error updating 404 page.', { id: toastId });
    }
  };

  if (!drive) {
    return <p className="text-sm text-muted-foreground">Loading…</p>;
  }

  if (!canManageDrive) {
    return (
      <p className="text-sm text-muted-foreground">
        Only the drive owner or an admin can assign the front or 404 page.
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-2 min-w-0">
          <Home className="h-4 w-4 text-muted-foreground flex-shrink-0" />
          <div className="min-w-0">
            <div className="font-medium text-sm">Site front page</div>
            <p className="text-xs text-muted-foreground">
              {isHomePage ? 'This is the first page of this drive\'s published site.' : 'The first page of this drive\'s published site. It shows once this page is published.'}
            </p>
          </div>
        </div>
        <Button variant={isHomePage ? 'outline' : 'default'} size="sm" onClick={handleHomeToggle}>
          {isHomePage ? 'Remove' : 'Set as front page'}
        </Button>
      </div>
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-2 min-w-0">
          <FileQuestion className="h-4 w-4 text-muted-foreground flex-shrink-0" />
          <div className="min-w-0">
            <div className="font-medium text-sm">404 page</div>
            <p className="text-xs text-muted-foreground">
              {isNotFoundPage ? 'Shown for any unknown URL on this drive\'s published site. Edits go live when you update it here or publish this page.' : 'Falls back to the generic branded 404 page.'}
            </p>
          </div>
        </div>
        <div className="flex flex-shrink-0 items-center gap-2">
          {isNotFoundPage && (
            <Button size="sm" onClick={handleNotFoundUpdate} aria-label="Update 404 page">
              Update
            </Button>
          )}
          <Button variant={isNotFoundPage ? 'outline' : 'default'} size="sm" onClick={handleNotFoundToggle}>
            {isNotFoundPage ? 'Remove' : 'Set as 404 page'}
          </Button>
        </div>
      </div>
    </div>
  );
}
