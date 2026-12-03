'use client';

import { useId, useState } from 'react';
import useSWR from 'swr';
import { desktopPairingAction } from '@pagespace/lib/env-bridge/desktop-pairing';
import type { Drive } from '@pagespace/lib/types';
import { fetchJSON, post } from '@/retained/lib/auth/auth-fetch';
import { runWebauthnStepUp } from '@/retained/lib/auth/step-up-ceremony';
import { Button } from '@/retained/components/ui/button';

export function ConnectComputer({ homeDriveId }: { homeDriveId: string }) {
  const [open, setOpen] = useState(false);
  const [selectedDrive, setSelectedDrive] = useState(homeDriveId);
  const [busy, setBusy] = useState(false);
  const [requestId, setRequestId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const driveFieldId = useId();
  const { data, error: driveError, mutate } = useSWR(open ? '/api/drives' : null, fetchJSON<Drive[]>);
  const drives = data?.filter((drive) => !drive.isTrashed && (drive.isOwned || drive.role === 'ADMIN')) ?? [];
  const driveId = !driveError && drives.some((drive) => drive.id === selectedDrive) ? selectedDrive : '';

  async function pair() {
    setBusy(true);
    setError('');
    try {
      if (await window.electron?.localBridge?.openSetup(driveId).catch(() => false)) return;
      const stepUpToken = await runWebauthnStepUp(desktopPairingAction(driveId, window.location.origin));
      const result = await post<{ requestId: string }>('/api/env-bridge/desktop-pairing', {
        action: 'issue', driveId, stepUpToken,
      });
      setRequestId(result.requestId);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '';
      setError(message === 'no_passkey'
        ? 'Add a PageSpace passkey in account settings to connect this computer.'
        : message || 'Could not verify your passkey. Try again.');
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Connect this computer</Button>;
  }
  return (
    <div className="space-y-2">
      <label htmlFor={driveFieldId} className="block text-sm font-medium">Drive for this computer</label>
      <select id={driveFieldId} className="max-w-full rounded-md border border-hairline bg-fill p-2 text-sm"
        value={driveId} disabled={busy || drives.length === 0 || !!driveError}
        onChange={(event) => { setSelectedDrive(event.target.value); setRequestId(null); }}>
        <option value="" disabled>Choose a drive</option>
        {drives.map((drive) => <option key={drive.id} value={drive.id}>{drive.name}</option>)}
      </select>
      {!data && !driveError && <p role="status" className="text-sm text-ink-muted">Loading drives…</p>}
      {driveError && <Button size="sm" variant="outline" onClick={() => void mutate()}>Retry loading drives</Button>}
      {data && drives.length === 0 && <p className="text-sm text-ink-muted">Pairing requires a drive you own or administer.</p>}
      {error && <p role="alert" className="text-sm text-status-danger">{error}</p>}
      {requestId ? (
        <div className="space-y-2">
          <Button size="sm" asChild><a href={`pagespace://connect-computer?request=${encodeURIComponent(requestId)}`}>Open PageSpace Desktop</a></Button>
          <p className="text-sm text-ink-muted">Sign in to Desktop with this account. The request expires in five minutes.</p>
          <Button size="sm" variant="outline" onClick={() => setRequestId(null)}>Start a new request</Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={!driveId || busy} onClick={() => void pair()}>
            {busy ? 'Verifying…' : 'Continue pairing'}
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => { setOpen(false); setError(''); }}>Cancel</Button>
        </div>
      )}
    </div>
  );
}
