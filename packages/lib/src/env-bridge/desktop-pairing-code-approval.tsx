'use client';

import React, { useEffect, useState } from 'react';
import { z } from 'zod';
import { normalizeUserCode } from '../auth/oauth/user-code';
import { desktopPairingDecision, desktopPairingUserCode } from './desktop-pairing';
import { ACCESS_LEVEL_LABELS, ACCESS_LEVEL_SUMMARIES, accessLevelSchema } from './access-level';
import { withPairingDeadline } from './desktop-pairing-client';

/**
 * What the server answers a code lookup with. `accessLevel` is present when
 * the request was started WITH a level. A request Desktop started carries
 * none: Desktop asks for the level in its consent dialog AFTER the browser
 * approval, and the level rides the finalization instead — this page then
 * says what Desktop will ask for. Absent, too, for a request an older
 * Desktop build started.
 */
const reviewSchema = z.object({
  machineName: z.string(),
  driveId: z.string(),
  driveName: z.string(),
  accessLevel: accessLevelSchema.optional(),
});
const button = 'rounded-md border px-3 py-2 text-sm font-medium disabled:opacity-50';

function finalDecision(result: unknown): 'approved' | 'denied' | undefined {
  const parsed = desktopPairingDecision.safeParse(result);
  if (parsed.success && parsed.data.status !== 'pending') return parsed.data.status;
}

/**
 * The page an owner approves a Desktop device code on (LEN-5): one click, no
 * passkey. It names the computer, the drive and what will be possible on the
 * computer, and sending the decision is the whole of the Allow — being signed
 * in to the same account on the same deployment is what stands behind it.
 */
export function DesktopPairingCodeApproval({ initialCode, accountHref, post }: {
  initialCode?: string;
  accountHref: string;
  post(body: Record<string, string>, signal: AbortSignal): Promise<unknown>;
}) {
  const [input, setInput] = useState(initialCode ?? '');
  const [lookup, setLookup] = useState({ code: initialCode ?? '' });
  const reviewCode = lookup.code;
  const [review, setReview] = useState<z.infer<typeof reviewSchema>>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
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
      await withPairingDeadline((signal) => sendDecision({ action: allow ? 'approve' : 'deny', userCode: reviewCode }, signal), 15_000);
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
    // LEN-27: approving is not connecting. Desktop still asks for the folder and runs its consent dialog,
    // and a cancel there connects nothing — this page cannot see that, so it never claims a connection.
    ? `Approved. Finish in PageSpace Desktop: ${review?.machineName ?? 'this computer'} connects to ${review?.driveName ?? 'the drive'}${review?.accessLevel ? ` at ${ACCESS_LEVEL_LABELS[review.accessLevel]}` : ''} once you choose its folder and confirm there. If you cancel in Desktop, nothing is connected.`
    : 'Pairing denied. No computer was connected.'}</p>;

  const level = review?.accessLevel;
  return (
    <div className="space-y-4">
      {review ? (
        <>
          <h2 className="text-base font-semibold">Allow this computer to connect?</h2>
          <p>Confirm that <strong>{review.machineName}</strong> shows <strong>{reviewCode}</strong>. This computer is requesting access to <strong>{review.driveName}</strong>.</p>
          <p>
            {level
              ? `It will be connected at ${ACCESS_LEVEL_LABELS[level]}: ${ACCESS_LEVEL_SUMMARIES[level]}`
              : 'PageSpace can read files in the folder chosen in Desktop. Anything else it may do was chosen there too.'}
            {' '}Only approve a computer and folder you control.
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={button} disabled={busy} onClick={() => void decide(true)}>
              {busy ? 'Working…' : 'Allow'}
            </button>
            <button type="button" className={button} disabled={busy} onClick={() => void decide(false)}>Deny</button>
            <button type="button" className="text-sm underline" disabled={busy} onClick={() => {
              setReview(undefined);
              setLookup({ code: '' });
              setInput('');
              setMessage('');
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
      {message && <p role="alert">{message} <a className="underline" href={accountHref}>Account settings</a></p>}
    </div>
  );
}
