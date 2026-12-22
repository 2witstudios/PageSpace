'use client';

import { useEffect } from 'react';
import { EnvironmentsManager } from '@/retained/components/settings/EnvironmentsManager';
import { Button } from '@/retained/components/ui/button';
import { useDriveStore } from '@/retained/hooks/useDrive';
import { computerSetupUrl } from '@/retained/lib/open-computer-setup';
import { renderEmptyState, renderLoadingState } from '../../frame/edge-state/edge-state.render';

/**
 * A drive's environments. Owners and admins can connect this computer to the drive and remove
 * any environment; what each viewer may do on one is decided per row by the retained manager.
 */
export function DriveEnvironments({ driveId }: { readonly driveId: string }) {
  const drive = useDriveStore((state) => state.drives.find(({ id }) => id === driveId));
  const isLoading = useDriveStore((state) => state.isLoading);
  const lastFetched = useDriveStore((state) => state.lastFetched);
  const fetchDrives = useDriveStore((state) => state.fetchDrives);

  useEffect(() => {
    void fetchDrives();
  }, [fetchDrives]);

  if (drive === undefined) {
    return isLoading || lastFetched === 0
      ? renderLoadingState('Loading environments…')
      : renderEmptyState({ title: 'Drive not found', detail: 'You are not a member of this drive.' });
  }
  const canAdminister = drive.isOwned || drive.role === 'ADMIN';
  return (
    <div className="flex flex-col gap-6">
      {canAdminister ? (
        <div>
          <Button asChild size="sm" variant="outline">
            <a href={computerSetupUrl(driveId)}>Connect this computer</a>
          </Button>
        </div>
      ) : null}
      <EnvironmentsManager driveId={driveId} canAdminister={canAdminister} />
    </div>
  );
}
