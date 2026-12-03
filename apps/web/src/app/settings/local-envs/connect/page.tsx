'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { desktopPairingAction } from '@pagespace/lib/env-bridge/desktop-pairing';
import { runWebauthnStepUp } from '@/lib/auth/step-up-ceremony';
import { fetchJSON, post } from '@/lib/auth/auth-fetch';
import type { Drive } from '@pagespace/lib/types';

export default function ConnectComputerPage() {
  const { data: drives = [], error: driveError, isLoading, mutate } = useSWR('/api/drives', fetchJSON<Drive[]>);
  const [selected, setSelected] = useState('');
  const [requestId, setRequestId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [needsPasskey, setNeedsPasskey] = useState(false);
  const allowedDrives = drives.filter((drive) => !drive.isTrashed && (drive.isOwned || drive.role === 'ADMIN'));
  const driveId = !driveError && allowedDrives.some((drive) => drive.id === selected) ? selected : '';

  useEffect(() => {
    setSelected(new URLSearchParams(window.location.search).get('drive') ?? '');
  }, []);

  async function confirmWithPasskey() {
    setBusy(true);
    setError('');
    setNeedsPasskey(false);
    setRequestId(null);
    try {
      const stepUpToken = await runWebauthnStepUp(desktopPairingAction(driveId, window.location.origin));
      const result = await post<{ requestId: string }>('/api/env-bridge/desktop-pairing', { action: 'issue', driveId, stepUpToken });
      setRequestId(result.requestId);
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : '';
      setNeedsPasskey(reason === 'no_passkey');
      setError(reason === 'no_passkey'
        ? 'Add a PageSpace passkey to connect this computer.'
        : reason || 'Could not verify your passkey. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-xl space-y-5 px-6 py-10">
      <Button variant="ghost" asChild><Link href="/settings/local-envs">Back to Local environments</Link></Button>
      <Card>
        <CardHeader>
          <CardTitle>Connect this computer</CardTitle>
          <CardDescription>Use a passkey to confirm your PageSpace account. Then choose a project folder and review permissions in PageSpace Desktop on macOS 15.4 or later.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1">
            <label htmlFor="pairing-drive" className="block text-sm font-medium">Drive</label>
            <select
              id="pairing-drive"
              className="w-full rounded-md border border-input bg-background p-2 text-sm"
              value={driveId}
              disabled={busy || isLoading || !!driveError || !allowedDrives.length}
              onChange={(event) => { setSelected(event.target.value); setRequestId(null); }}
            >
              <option value="" disabled>Choose a drive you own or administer</option>
              {allowedDrives.map((drive) => <option key={drive.id} value={drive.id}>{drive.name}</option>)}
            </select>
          </div>
          {isLoading && <p role="status" className="text-sm text-muted-foreground">Loading drives…</p>}
          {driveError && (
            <div className="space-y-2">
              <p role="alert" className="text-sm text-destructive">Could not load your drives.</p>
              <Button variant="outline" size="sm" disabled={isLoading} onClick={() => { void mutate(); }}>Retry</Button>
            </div>
          )}
          {!isLoading && !driveError && allowedDrives.length === 0 && (
            <p className="text-sm text-muted-foreground">You need a drive you own or administer to connect this computer.</p>
          )}
          {error && <p role="alert" className="text-sm text-destructive">{error}{' '}
            {needsPasskey && <Link className="underline" href="/settings/account">Open account settings</Link>}
          </p>}
          {requestId ? (
            <div className="space-y-3">
              <Button asChild><a href={`pagespace://connect-computer?request=${encodeURIComponent(requestId)}`}>Open PageSpace Desktop</a></Button>
              <p className="text-sm text-muted-foreground">Sign in to Desktop with the same account. This request expires in five minutes.</p>
              <Button variant="link" className="px-0" onClick={() => setRequestId(null)}>Start a new request</Button>
            </div>
          ) : (
            <Button onClick={() => void confirmWithPasskey()} disabled={!driveId || busy}>{busy ? 'Verifying…' : 'Confirm with a passkey'}</Button>
          )}
          <p className="text-sm text-muted-foreground">
            <a className="underline" href="https://github.com/2witstudios/PageSpace/blob/master/packages/cli/README.md#pagespace-env--this-machine-as-a-local-environment">Advanced setup with the PageSpace CLI</a>
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
