'use client';

import { useState, type ReactElement } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { toast } from 'sonner';
import { useApiClient } from '@/imago/api/swr-provider';
import type { ApiClient } from '@/imago/api/client';
import { RetainedSurface } from '@/imago/retained-adapters/retained-provider';
import { RenameDialog } from '@/imago/retained/components/dialogs/RenameDialog';
import { DeleteDriveDialog } from '@/imago/retained/components/dialogs/DeleteDriveDialog';
import { useDriveStore } from '@/imago/retained/hooks/useDrive';
import { useFavorites as useFavoritesStore } from '@/imago/retained/hooks/useFavorites';
import { isNativeApp } from '@/imago/retained/lib/capacitor-bridge';
import { ObjectMenu } from '../../components/object-menu/object-menu';
import { objectMenuLabel } from '../../components/object-menu/object-menu-model';
import { FAVORITES } from '../../files/favorites/favorites';
import { DRIVES, type DriveSummary } from './drives';
import { driveFavoriteOf, driveMenuGroups } from './drive-menu-model';

const drivePath = (driveId: string): string => `/api/drives/${encodeURIComponent(driveId)}`;

/** PATCH /api/drives/[driveId] with the new name, as classic's Rename does. */
export const renameDrive = (client: ApiClient, driveId: string, name: string): Promise<unknown> =>
  client.apiFetch(drivePath(driveId), { method: 'PATCH', json: { name } });

/** DELETE /api/drives/[driveId]: moves the drive to the trash, as classic's Move to Trash does. */
export const trashDrive = (client: ApiClient, driveId: string): Promise<unknown> =>
  client.apiFetch(drivePath(driveId), { method: 'DELETE' });

export type DriveObjectMenuProps = {
  readonly drive: DriveSummary;
  /** Where Open goes. */
  readonly openHref: string;
  /** The control it anchors to when not a ⋯ (the rail's drive tile). */
  readonly trigger?: ReactElement;
  /** Controlled open state; without it the menu takes its ObjectMenuRow's. */
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
};

type DriveDialog = 'rename' | 'trash';

/**
 * A drive's object menu (IMX-6.2) on a drive row or the rail's drive tile: Open, Open in new tab,
 * Rename, Favorite, Drive settings, Members and Move to Trash, through the routes classic's
 * DriveContextMenu calls. Its dialogs mount only once asked for.
 */
export function DriveObjectMenu({ drive, openHref, trigger, open, onOpenChange }: DriveObjectMenuProps) {
  const client = useApiClient();
  const { mutate } = useSWRConfig();
  const favorites = useSWR<unknown>(FAVORITES).data;
  const [dialog, setDialog] = useState<DriveDialog | null>(null);
  const [deleting, setDeleting] = useState(false);
  const isFavorite = driveFavoriteOf(favorites, drive.id);

  const toggleFavorite = async () => {
    const toastId = toast.loading(isFavorite ? 'Removing from favorites...' : 'Adding to favorites...');
    try {
      const store = useFavoritesStore.getState();
      if (isFavorite) await store.removeFavorite(drive.id, 'drive');
      else await store.addFavorite(drive.id, 'drive');
      toast.success(`Drive ${isFavorite ? 'removed from' : 'added to'} favorites.`, { id: toastId });
    } catch {
      toast.error('Error updating favorites.', { id: toastId });
    } finally {
      void mutate(FAVORITES);
    }
  };

  const rename = async (name: string) => {
    const toastId = toast.loading('Renaming drive...');
    try {
      await renameDrive(client, drive.id, name);
      useDriveStore.getState().updateDrive(drive.id, { name });
      await mutate(DRIVES);
      toast.success('Drive renamed.', { id: toastId });
    } catch {
      toast.error('Error renaming drive.', { id: toastId });
    } finally {
      setDialog(null);
    }
  };

  const trash = async () => {
    setDeleting(true);
    const toastId = toast.loading('Moving drive to trash...');
    try {
      await trashDrive(client, drive.id);
      useDriveStore.getState().removeDrive(drive.id);
      await mutate(DRIVES);
      toast.success('Drive moved to trash.', { id: toastId });
    } catch {
      toast.error('Error moving drive to trash.', { id: toastId });
    } finally {
      setDeleting(false);
      setDialog(null);
    }
  };

  const groups = driveMenuGroups(
    { driveId: drive.id, canManage: drive.canManage === true, isFavorite, browserTabs: !isNativeApp(), openHref },
    { rename: () => setDialog('rename'), toggleFavorite: () => void toggleFavorite(), trash: () => setDialog('trash') },
  );

  return (
    <>
      <ObjectMenu label={objectMenuLabel(drive.name)} groups={groups} trigger={trigger} open={open} onOpenChange={onOpenChange} />
      {dialog === null ? null : (
        <RetainedSurface fill={false}>
          <RenameDialog
            isOpen={dialog === 'rename'}
            onClose={() => setDialog(null)}
            onRename={(name) => void rename(name)}
            initialName={drive.name}
            title="Rename Drive"
            description="Enter a new name for your drive."
          />
          <DeleteDriveDialog
            isOpen={dialog === 'trash'}
            onClose={() => setDialog(null)}
            onConfirm={() => void trash()}
            driveName={drive.name}
            isDeleting={deleting}
          />
        </RetainedSurface>
      )}
    </>
  );
}
