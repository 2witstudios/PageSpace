'use client';

import { useCallback, useEffect, useState } from 'react';
import useSWR from 'swr';
import { EnvironmentsManager } from '@/imago/retained/components/settings/EnvironmentsManager';
import { Button } from '@/imago/retained/components/ui/button';
import { useDriveStore } from '@/imago/retained/hooks/useDrive';
import { computerSetupUrl } from '@/imago/retained/lib/open-computer-setup';
import { renderEmptyState, renderErrorState, renderLoadingState } from '../../frame/edge-state/edge-state.render';

/** The viewer's own computers. apps/web answers 404 where local environments are off. */
const OWNER_MACHINES = '/api/env-bridge/machines';

/**
 * A drive's environments. Owners and admins can connect this computer to the drive and remove
 * any environment; what each viewer may do on one is decided per row by the retained manager.
 */
export function DriveEnvironments({ driveId }: { readonly driveId: string }) {
  const drive = useDriveStore((state) => state.drives.find(({ id }) => id === driveId));
  const fetchDrives = useDriveStore((state) => state.fetchDrives);
  const [read, setRead] = useState<'loading' | 'done' | 'failed'>('loading');
  const { data: machines } = useSWR<unknown>(OWNER_MACHINES);

  const readDrives = useCallback(
    async (force: boolean) => {
      setRead('loading');
      const before = useDriveStore.getState().lastFetched;
      await fetchDrives(false, force);
      // The store swallows a failed read and leaves its timestamp alone.
      const failed = force && useDriveStore.getState().lastFetched === before;
      setRead(failed ? 'failed' : 'done');
    },
    [fetchDrives],
  );

  // A drive the saved list already has needs no fresh read before it is drawn.
  const known = drive !== undefined;
  useEffect(() => {
    void readDrives(!known);
  }, [readDrives, known]);

  if (drive === undefined) {
    if (read === 'loading') return renderLoadingState('Loading environments…');
    return read === 'failed'
      ? renderErrorState({ title: 'Could not load this drive', retry: () => void readDrives(true) })
      : renderEmptyState({ title: 'Drive not found', detail: 'You are not a member of this drive.' });
  }
  const canAdminister = drive.isOwned || drive.role === 'ADMIN';
  return (
    <div className="flex flex-col gap-6">
      {canAdminister && machines !== undefined ? (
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
