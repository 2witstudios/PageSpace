'use client';

import { useId, useState } from 'react';
import useSWR from 'swr';
import { desktopPairingUnavailable, LOCAL_ENV_CLI_SETUP } from '@pagespace/lib/env-bridge/desktop-pairing-client';
import type { Drive } from '@pagespace/lib/types';
import { fetchJSON } from '@/imago/retained/lib/auth/auth-fetch';
import { computerSetupUrl } from '@/imago/retained/lib/open-computer-setup';
import { Button } from '@/imago/retained/components/ui/button';

export function ConnectComputer({ homeDriveId }: { homeDriveId: string }) {
  const [open, setOpen] = useState(false);
  const [selectedDrive, setSelectedDrive] = useState(homeDriveId);
  const driveFieldId = useId();
  const desktopProblem = open ? desktopPairingUnavailable(window.electron) : null;
  const { data, error: driveError, mutate } = useSWR(open && !desktopProblem ? '/api/drives' : null, fetchJSON<Drive[]>);
  const drives = data?.filter((drive) => !drive.isTrashed && (drive.isOwned || drive.role === 'ADMIN')) ?? [];
  const driveId = !driveError && drives.some((drive) => drive.id === selectedDrive) ? selectedDrive : '';

  if (!open) {
    return <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Connect this computer</Button>;
  }
  if (desktopProblem) {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-sm text-status-danger">{desktopProblem}</p>
        <div className="flex flex-wrap items-center gap-2">
          <a className="text-sm underline" href={LOCAL_ENV_CLI_SETUP}>Advanced setup with the PageSpace CLI</a>
          <Button size="sm" variant="outline" onClick={() => setOpen(false)}>Close</Button>
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <label htmlFor={driveFieldId} className="block text-sm font-medium">Drive for this computer</label>
      <select id={driveFieldId} className="max-w-full rounded-md border border-hairline bg-fill p-2 text-sm"
        value={driveId} disabled={drives.length === 0 || !!driveError}
        onChange={(event) => setSelectedDrive(event.target.value)}>
        <option value="" disabled>Choose a drive</option>
        {drives.map((drive) => <option key={drive.id} value={drive.id}>{drive.name}</option>)}
      </select>
      {!data && !driveError && <p role="status" className="text-sm text-ink-muted">Loading drives…</p>}
      {driveError && <Button size="sm" variant="outline" onClick={() => void mutate()}>Retry loading drives</Button>}
      {data && drives.length === 0 && <p className="text-sm text-ink-muted">Pairing requires a drive you own or administer.</p>}
      <div className="flex flex-wrap gap-2">
        {driveId ? (
          <Button size="sm" asChild><a href={computerSetupUrl(driveId)}>Continue pairing</a></Button>
        ) : (
          <Button size="sm" disabled>Continue pairing</Button>
        )}
        <Button size="sm" variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
      </div>
    </div>
  );
}
