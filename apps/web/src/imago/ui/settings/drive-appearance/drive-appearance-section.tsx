'use client';

import { useState, type ReactNode } from 'react';
import { useDriveStore } from '@/imago/retained/hooks/useDrive';
import { useMyOrganizations } from '@/imago/retained/hooks/useMyOrganizations';
import { useDriveSettings, type WriteResult } from '../use-drive-settings/use-drive-settings';
import { renderDriveAppearance } from './drive-appearance-section.render';

export function DriveAppearanceSection({ driveId }: { readonly driveId: string }): ReactNode {
  const { drive, actions, uploadAvatar, removeAvatar, setColor } = useDriveSettings(driveId);
  const { orgById } = useMyOrganizations();
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  if (drive === undefined || actions?.appearance !== true) return null;

  async function save(write: () => Promise<WriteResult>): Promise<void> {
    setPending(true);
    setRefusal(null);
    try {
      const result = await write();
      if (result.ok) {
        await useDriveStore.getState().fetchDrives(false, true);
      } else {
        setRefusal(result.refusal);
      }
    } finally {
      setPending(false);
    }
  }

  return renderDriveAppearance({
    drive,
    orgAvatarUrl: orgById(drive.orgId)?.avatarUrl ?? null,
    pending,
    refusal,
    upload: (file) => void save(() => uploadAvatar(file)),
    remove: () => void save(removeAvatar),
    setColor: (color) => void save(() => setColor(color)),
  });
}
