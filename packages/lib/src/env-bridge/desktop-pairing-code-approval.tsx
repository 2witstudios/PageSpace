'use client';

import React, { useEffect, useState } from 'react';
import { z } from 'zod';
import { normalizeUserCode } from '../auth/oauth/user-code';
import { desktopPairingAction, desktopPairingDecision, desktopPairingUserCode } from './desktop-pairing';
import { requestDesktopPairing, withPairingDeadline } from './desktop-pairing-client';

const reviewSchema = z.object({ machineName: z.string(), driveId: z.string(), driveName: z.string() });
const button = 'rounded-md border px-3 py-2 text-sm font-medium disabled:opacity-50';

function finalDecision(result: unknown): 'approved' | 'denied' | undefined {
  const parsed = desktopPairingDecision.safeParse(result);
  if (parsed.success && parsed.data.status !== 'pending') return parsed.data.status;
}

export function DesktopPairingCodeApproval({ initialCode, accountHref, post, verify }: {
  initialCode?: string;
  accountHref: string;
  post(body: Record<string, string>, signal: AbortSignal): Promise<unknown>;
  verify(binding: Record<string, string>, signal: AbortSignal): Promise<string>;
}) {
  const [input, setInput] = useState(initialCode ?? '');
  const [lookup, setLookup] = useState({ code: initialCode ?? '' });
  const reviewCode = lookup.code;
  const [review, setReview] = useState<z.infer<typeof reviewSchema>>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [showAccount, setShowAccount] = useState(false);
  const [decision, setDecision] = useState<'approved' | 'denied'>();

  useEffect(() => {
    if (!reviewCode) return;
    let active = true;
    setBusy(true);
    setMessage('');
    void withPairingDeadline((signal) => post({ action: 'review', userCode: reviewCode }, signal), 15_000)
      .then((result) => {
        if (!active) return;
        const settled = finalDecision(result);
        if (settled) setDecision(settled);
        else setReview(reviewSchema.parse(result));
      })
      .catch(() => {
        if (active) {
          setReview(undefined);
          setMessage('Could not find this request. Check the code, sign in with the same account, or start again in Desktop.');
        }
      })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [lookup, reviewCode, post]);

  async function decide(allow: boolean) {
    if (!review || busy) return;
    setBusy(true);
    setMessage('');
    setShowAccount(false);
    let decisionSent = false;
    let settled: 'approved' | 'denied' | undefined;
    const sendDecision = async (body: Record<string, string>, signal: AbortSignal) => {
      decisionSent = true;
      settled = finalDecision(await post(body, signal));
      if (!settled) throw new Error('Pairing decision was not recorded.');
    };
    const reconcile = async () => {
      if (!decisionSent) return undefined;
      return withPairingDeadline((signal) => post({ action: 'review', userCode: reviewCode }, signal), 5_000)
        .then(finalDecision, () => undefined);
    };
    try {
      if (allow) {
        const binding = desktopPairingAction(review.driveId, window.location.origin, reviewCode);
        const result = await requestDesktopPairing({
          verify: (signal) => verify(binding, signal),
          issue: (stepUpToken, signal) => sendDecision({ action: 'approve', userCode: reviewCode, stepUpToken }, signal),
          onVerified: () => {},
        });
        if (result.message) {
          const recovered = await reconcile();
          if (recovered) { setDecision(recovered); return; }
          setMessage(result.message);
          setShowAccount(Boolean(result.showAccountSettings));
          return;
        }
      } else {
        await withPairingDeadline((signal) => sendDecision({ action: 'deny', userCode: reviewCode }, signal), 15_000);
      }
      setDecision(settled);
    } catch {
      const recovered = await reconcile();
      if (recovered) setDecision(recovered);
      else setMessage('Could not send your decision. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  if (decision) return <p role="status">{decision === 'approved'
    ? 'Pairing approved. Return to PageSpace Desktop to choose the project folder and review what PageSpace may do.'
    : 'Pairing denied. No computer was connected.'}</p>;

  return (
    <div className="space-y-4">
      {review ? (
        <>
          <h2 className="text-base font-semibold">Allow this computer to connect?</h2>
          <p>Confirm that <strong>{review.machineName}</strong> shows <strong>{reviewCode}</strong>. This computer is requesting access to <strong>{review.driveName}</strong>.</p>
          <p>PageSpace can read files in the folder you select. If you also allow writing files or running commands in Desktop, those actions run with your user account’s permissions. Only approve a computer and folder you control.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={button} disabled={busy} onClick={() => void decide(true)}>
              {busy ? 'Working…' : 'Allow with a passkey'}
            </button>
            <button type="button" className={button} disabled={busy} onClick={() => void decide(false)}>Deny</button>
            <button type="button" className="text-sm underline" disabled={busy} onClick={() => {
              setReview(undefined);
              setLookup({ code: '' });
              setInput('');
              setMessage('');
              setShowAccount(false);
            }}>Use a different code</button>
          </div>
        </>
      ) : (
        <form className="space-y-2" onSubmit={(event) => {
          event.preventDefault();
          const raw = normalizeUserCode(input);
          const code = desktopPairingUserCode.safeParse(`${raw.slice(0, 4)}-${raw.slice(4)}`);
          if (!code.success) { setMessage('Enter the eight-character code shown in Desktop.'); return; }
          setLookup({ code: code.data });
        }}>
          <label className="block text-sm font-medium">
            Device code
            <input className="ml-2 rounded-md border bg-transparent p-2" value={input} maxLength={12}
              placeholder="XXXX-XXXX" autoCapitalize="characters" onChange={(event) => setInput(event.target.value)} />
          </label>
          <button className={button} disabled={busy}>{busy ? 'Looking up code…' : 'Review request'}</button>
        </form>
      )}
      {message && <p role="alert">{message} {showAccount && <a className="underline" href={accountHref}>Open account settings</a>}</p>}
    </div>
  );
}
