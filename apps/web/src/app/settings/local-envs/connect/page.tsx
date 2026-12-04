'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { desktopPairingAction, desktopPairingId } from '@pagespace/lib/env-bridge/desktop-pairing';
import { desktopPairingUnavailable, LOCAL_ENV_CLI_SETUP, tryOpenDesktopPairing, withPairingDeadline } from '@pagespace/lib/env-bridge/desktop-pairing-client';
import { runWebauthnStepUp } from '@/lib/auth/step-up-ceremony';
import { fetchJSON, post } from '@/lib/auth/auth-fetch';
import type { Drive } from '@pagespace/lib/types';

export default function ConnectComputerPage() {
  const { data: drives = [], error: driveError, isLoading, mutate } = useSWR('/api/drives', fetchJSON<Drive[]>);
  const [selected, setSelected] = useState('');
  const [inDesktop, setInDesktop] = useState(false);
  const [browserHandoff, setBrowserHandoff] = useState<'idle' | 'opening' | 'opened' | 'failed'>('idle');
  const [requestId, setRequestId] = useState<string | null>(null);
  const [stage, setStage] = useState<'idle' | 'passkey' | 'issue'>('idle');
  const [error, setError] = useState('');
  const [showAccountSettings, setShowAccountSettings] = useState(false);
  const allowedDrives = drives.filter((drive) => !drive.isTrashed && (drive.isOwned || drive.role === 'ADMIN'));
  const driveId = !driveError && allowedDrives.some((drive) => drive.id === selected) ? selected : '';
  const busy = stage !== 'idle' || browserHandoff === 'opening';
  const desktopProblem = inDesktop ? desktopPairingUnavailable(window.electron) : null;

  useEffect(() => {
    setInDesktop(Boolean(window.electron));
    setSelected(new URLSearchParams(window.location.search).get('drive') ?? '');
  }, []);

  async function openBrowser() {
    setBrowserHandoff('opening');
    const opened = await tryOpenDesktopPairing(window.electron, driveId);
    setBrowserHandoff(opened ? 'opened' : 'failed');
  }

  async function confirmWithPasskey() {
    if (window.electron || !driveId || busy) return;
    setStage('passkey');
    setError('');
    setShowAccountSettings(false);
    setRequestId(null);
    try {
      const binding = desktopPairingAction(driveId, window.location.origin);
      const stepUpToken = await withPairingDeadline((signal) => runWebauthnStepUp(binding, signal), 90_000);
      setStage('issue');
      try {
        const result = await withPairingDeadline(
          (signal) => post<{ requestId: string }>(
            '/api/env-bridge/desktop-pairing', { action: 'issue', driveId, stepUpToken }, { signal },
          ),
          15_000,
        );
        setRequestId(desktopPairingId.parse(result.requestId));
      } catch (cause) {
        setError(cause instanceof Error && cause.name === 'TimeoutError'
          ? 'Creating the Desktop pairing request timed out. Check your connection and try again.'
          : 'Could not create a Desktop pairing request. Check your connection and drive access, then try again.');
      }
    } catch (cause) {
      const reason = cause instanceof Error || cause instanceof DOMException ? cause : null;
      if (reason?.message === 'no_passkey') {
        setShowAccountSettings(true);
        setError('Add a PageSpace passkey to connect this computer.');
      } else if (reason?.name === 'NotAllowedError' || reason?.name === 'AbortError') {
        setShowAccountSettings(true);
        setError('We couldn’t use a passkey for this PageSpace account. Try again from the browser or device where you saved it, or add a passkey in Account settings.');
      } else {
        setError(reason?.name === 'TimeoutError'
          ? 'Passkey verification timed out. Check your connection and try again.'
          : 'Could not verify your passkey. Try again from a browser that can access your PageSpace passkey.');
      }
    } finally {
      setStage('idle');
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
            {showAccountSettings && <Link className="underline" href="/settings/account">Open account settings</Link>}
          </p>}
          {inDesktop ? (
            <div className="space-y-3">
              {desktopProblem ? (
                <p role="alert" className="text-sm text-destructive">{desktopProblem}</p>
              ) : (
                <>
                  <Button onClick={() => void openBrowser()} disabled={!driveId || busy}>
                    {browserHandoff === 'opening' ? 'Opening browser…' : 'Open in system browser'}
                  </Button>
                  {browserHandoff === 'opened' && <p role="status">Continue pairing in your browser.</p>}
                  {browserHandoff === 'failed' && (
                    <p role="alert" className="text-sm text-destructive">
                      Desktop could not open your browser. Try again or copy the pairing page address into your browser.
                    </p>
                  )}
                  <label className="block space-y-1 text-sm">
                    <span>Pairing page address for your system browser</span>
                    <input className="w-full rounded-md border border-input bg-background p-2"
                      readOnly value={new URL(`?drive=${encodeURIComponent(driveId)}`, window.location.href).href}
                      onFocus={(event) => event.currentTarget.select()} />
                  </label>
                </>
              )}
            </div>
          ) : requestId ? (
            <div className="space-y-3">
              <Button asChild><a href={`pagespace://connect-computer?request=${encodeURIComponent(requestId)}`}>Open PageSpace Desktop</a></Button>
              <p className="text-sm text-muted-foreground">Sign in to a version of PageSpace Desktop with computer pairing support using the same account. If Desktop does not open the folder picker, check your installed version. This request expires in five minutes.</p>
              <Button variant="link" className="px-0" onClick={() => setRequestId(null)}>Start a new request</Button>
            </div>
          ) : (
            <Button onClick={() => void confirmWithPasskey()} disabled={!driveId || busy}>
              {stage === 'passkey' ? 'Verifying passkey…' : stage === 'issue' ? 'Creating pairing request…' : 'Confirm with a passkey'}
            </Button>
          )}
          <p className="text-sm text-muted-foreground">
            <a className="underline" href={LOCAL_ENV_CLI_SETUP}>Advanced setup with the PageSpace CLI</a>
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
