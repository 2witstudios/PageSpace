'use client';

import React, { useEffect, useState, type FormEvent } from 'react';
import { desktopPairingAction, desktopPairingSurfaces, desktopPairingUserCode, type DesktopPairingBrowserHandoff, type DesktopPairingSurface } from './desktop-pairing';
import { DesktopPairingCodeApproval } from './desktop-pairing-code-approval';
import {
  desktopPairingUnavailable, LOCAL_ENV_CLI_SETUP, requestDesktopPairing, tryOpenDesktopPairing,
  type DesktopPairingClient,
} from './desktop-pairing-client';

const buttonClass = 'rounded-md border px-3 py-2 text-sm font-medium disabled:opacity-50';

interface PairingDrive {
  id: string;
  name: string;
  isTrashed?: boolean;
  isOwned?: boolean;
  role?: string | null;
}

export function DesktopPairingScreen({ surface, accountHref, drives, loading, driveError, reloadDrives, getDesktopClient, post, verify }: {
  surface: DesktopPairingSurface;
  accountHref: string;
  drives: readonly PairingDrive[];
  loading: boolean;
  driveError: boolean;
  reloadDrives(): void;
  getDesktopClient(): DesktopPairingClient | undefined;
  post(body: Record<string, string>, signal: AbortSignal): Promise<unknown>;
  verify(binding: Record<string, string>, signal: AbortSignal): Promise<string>;
}) {
  const [selected, setSelected] = useState('');
  const [inDesktop, setInDesktop] = useState(false);
  const [reviewCode, setReviewCode] = useState<string | null>(null);
  const [handoff, setHandoff] = useState<DesktopPairingBrowserHandoff>();
  const [browserStatus, setBrowserStatus] = useState<'opening' | 'opened' | 'failed'>();
  const [requestId, setRequestId] = useState<string>();
  const [stage, setStage] = useState<'passkey' | 'issue'>();
  const [error, setError] = useState('');
  const [showAccount, setShowAccount] = useState(false);
  const allowed = drives.filter((drive) => !drive.isTrashed && (drive.isOwned || drive.role === 'ADMIN'));
  const driveId = !driveError && allowed.some((drive) => drive.id === selected) ? selected : '';
  const busy = Boolean(stage) || browserStatus === 'opening';
  const desktopProblem = inDesktop ? desktopPairingUnavailable(getDesktopClient()) : null;

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const inDesktop = Boolean(getDesktopClient());
    setInDesktop(inDesktop);
    setSelected(params.get('drive') ?? '');
    const pathCode = desktopPairingUserCode.safeParse(window.location.pathname.slice(desktopPairingSurfaces[surface].length + 1));
    if (!inDesktop && (pathCode.success || params.has('code') || params.has('review'))) {
      setReviewCode(pathCode.success ? pathCode.data : params.get('code') ?? '');
    }
  }, [getDesktopClient, surface]);

  async function openBrowser() {
    setBrowserStatus('opening');
    setHandoff(undefined);
    const opened = await tryOpenDesktopPairing(getDesktopClient(), driveId, surface === 'classic' ? undefined : surface);
    if (typeof opened === 'object') setHandoff(opened);
    setBrowserStatus((typeof opened === 'object' ? opened.opened : opened) ? 'opened' : 'failed');
  }

  async function confirm(event: FormEvent) {
    event.preventDefault();
    if (getDesktopClient() || !driveId || busy) return;
    setStage('passkey');
    setError('');
    setShowAccount(false);
    const binding = desktopPairingAction(driveId, window.location.origin);
    try {
      const result = await requestDesktopPairing({
        verify: (signal) => verify(binding, signal),
        issue: async (stepUpToken, signal) => {
          const result = await post({ action: 'issue', driveId, stepUpToken }, signal);
          return { requestId: (result as { requestId: string }).requestId };
        },
        onVerified: () => setStage('issue'),
      });
      setRequestId(result.requestId);
      setError(result.message ?? '');
      setShowAccount(Boolean(result.showAccountSettings));
    } finally {
      setStage(undefined);
    }
  }

  return (
    <div className="space-y-4">
      {reviewCode !== null ? <DesktopPairingCodeApproval initialCode={reviewCode} accountHref={accountHref} post={post} verify={verify} /> : (
        <>
          <label className="block space-y-1 text-sm font-medium">
            <span>Drive</span>
            <select className="block w-full rounded-md border bg-transparent p-2" value={driveId}
              disabled={busy || Boolean(handoff) || loading || driveError || !allowed.length}
              onChange={(event) => {
                setSelected(event.target.value);
                setRequestId(undefined);
                setHandoff(undefined);
                setBrowserStatus(undefined);
              }}>
              <option value="" disabled>Choose a drive you own or administer</option>
              {allowed.map((drive) => <option key={drive.id} value={drive.id}>{drive.name}</option>)}
            </select>
          </label>
          {loading && <p role="status">Loading drives…</p>}
          {driveError && <div><p role="alert">Could not load your drives.</p><button type="button" className={buttonClass} onClick={reloadDrives}>Retry</button></div>}
          {!loading && !driveError && allowed.length === 0 && <p>You need a drive you own or administer to connect this computer.</p>}
          {error && <p role="alert">{error} {showAccount && <a className="underline" href={accountHref}>Open account settings</a>}</p>}
          {inDesktop ? (
            desktopProblem ? <p role="alert">{desktopProblem}</p> : (
              <div className="space-y-3">
                <button className={buttonClass} type="button" disabled={!driveId || busy} onClick={() => void openBrowser()}>
                    {browserStatus === 'opening' ? 'Opening browser…' : handoff ? 'Open browser again' : 'Open in system browser'}
                </button>
                {browserStatus === 'opened' && <p role="status">Continue pairing in your browser.</p>}
                {handoff && <p>Device code <strong className="font-mono">{handoff.userCode}</strong></p>}
                {browserStatus === 'failed' && <p role="alert">Desktop could not open your browser. Try again or copy the pairing page address into your browser.</p>}
                <label className="block space-y-1 text-sm">
                  <span>Pairing page address for your system browser</span>
                  <input className="block w-full rounded-md border bg-transparent p-2" readOnly
                    value={handoff?.url ?? new URL(`?drive=${encodeURIComponent(driveId)}`, window.location.href).href}
                    onFocus={(event) => event.currentTarget.select()} />
                </label>
              </div>
            )
          ) : requestId ? (
            <div className="space-y-2">
              <a className={buttonClass} href={`pagespace://connect-computer?request=${encodeURIComponent(requestId)}`}>Open PageSpace Desktop</a>
              <p>Use the same account in Desktop. This request expires in five minutes.</p>
              <button type="button" className="underline" onClick={() => setRequestId(undefined)}>Start a new request</button>
            </div>
          ) : (
            <form className="flex flex-wrap items-center gap-3" onSubmit={(event) => void confirm(event)}>
              <button className={buttonClass} disabled={!driveId || busy}>
                {stage === 'passkey' ? 'Verifying passkey…' : stage === 'issue' ? 'Creating pairing request…' : 'Confirm with a passkey'}
              </button>
              <button type="button" className="text-sm underline" disabled={busy} onClick={() => setReviewCode('')}>Enter a device code</button>
            </form>
          )}
        </>
      )}
      <a className="text-sm underline" href={LOCAL_ENV_CLI_SETUP}>Advanced setup with the PageSpace CLI</a>
    </div>
  );
}
