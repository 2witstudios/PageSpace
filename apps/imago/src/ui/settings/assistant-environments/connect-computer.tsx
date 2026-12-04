'use client';

import { useId, useState } from 'react';
import useSWR from 'swr';
import { desktopPairingUnavailable, LOCAL_ENV_CLI_SETUP } from '@pagespace/lib/env-bridge/desktop-pairing-client';
import type { Drive } from '@pagespace/lib/types';
import { fetchJSON } from '@/retained/lib/auth/auth-fetch';
import { computerSetupUrl, openComputerSetup } from '@/retained/lib/open-computer-setup';
import { Button } from '@/retained/components/ui/button';

export function ConnectComputer({ homeDriveId }: { homeDriveId: string }) {
  const [open, setOpen] = useState(false);
  const [selectedDrive, setSelectedDrive] = useState(homeDriveId);
  const [busy, setBusy] = useState(false);
  const [openedBrowser, setOpenedBrowser] = useState(false);
  const driveFieldId = useId();
  const desktopProblem = open ? desktopPairingUnavailable(window.electron) : null;
  const { data, error: driveError, mutate } = useSWR(open && !desktopProblem ? '/api/drives' : null, fetchJSON<Drive[]>);
  const drives = data?.filter((drive) => !drive.isTrashed && (drive.isOwned || drive.role === 'ADMIN')) ?? [];
  const driveId = !driveError && drives.some((drive) => drive.id === selectedDrive) ? selectedDrive : '';

  async function pair() {
    setBusy(true);
    setOpenedBrowser(false);
    try {
      setOpenedBrowser(await openComputerSetup(driveId));
    } finally {
      setBusy(false);
    }
  }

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
        value={driveId} disabled={busy || drives.length === 0 || !!driveError}
        onChange={(event) => { setSelectedDrive(event.target.value); setOpenedBrowser(false); }}>
        <option value="" disabled>Choose a drive</option>
        {drives.map((drive) => <option key={drive.id} value={drive.id}>{drive.name}</option>)}
      </select>
      {!data && !driveError && <p role="status" className="text-sm text-ink-muted">Loading drives…</p>}
      {driveError && <Button size="sm" variant="outline" onClick={() => void mutate()}>Retry loading drives</Button>}
      {data && drives.length === 0 && <p className="text-sm text-ink-muted">Pairing requires a drive you own or administer.</p>}
      {openedBrowser && <p role="status" className="text-sm text-ink-muted">Continue pairing in your browser.</p>}
      <div className="flex flex-wrap gap-2">
        {!window.electron && driveId ? (
          <Button size="sm" asChild><a href={computerSetupUrl(driveId)}>Continue pairing</a></Button>
        ) : (
          <Button size="sm" disabled={!driveId || busy} onClick={() => void pair()}>
            {busy ? 'Opening browser…' : 'Continue pairing'}
          </Button>
        )}
        <Button size="sm" variant="outline" disabled={busy} onClick={() => { setOpen(false); setOpenedBrowser(false); }}>Cancel</Button>
      </div>
    </div>
  );
}
