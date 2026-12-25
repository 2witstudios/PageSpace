'use client';

import { useEffect, useState } from 'react';
import type { SurfaceDecision } from '@pagespace/lib/billing/spend-surface';

/** What a composer needs to know about who pays before it sends (JOURNEYS-2). */
export interface SendGate {
  /** No source has been shown yet, or it could not be checked: nothing can be sent. */
  sendDisabled: boolean;
  /** With `sendDisabled`: no source has been shown yet, and the first is being found. */
  isFindingPayer: boolean;
  /** The source shown is being checked again: a send waits for the answer. */
  sendWaits: boolean;
  /** Who pays, as last shown to or chosen by the person. A waiting send goes only when the check gives this same payer. */
  payer: string | null;
  /** The source is known and refuses to pay: a waiting send does not go. */
  sendRefused: boolean;
}

interface SpendPreview {
  spend: { resolved: SurfaceDecision } | null;
  /** The source the person just chose, before the next read has confirmed it. */
  chosen?: SurfaceDecision | null;
  isPending: boolean;
  error: unknown;
}

const OPEN: SendGate = { sendDisabled: false, isFindingPayer: false, sendWaits: false, payer: null, sendRefused: false };

function payerOf(context: string, resolved: SurfaceDecision): string {
  return JSON.stringify([
    context,
    resolved.kind,
    'source' in resolved ? resolved.source : null,
    'walletId' in resolved ? resolved.walletId : null,
    'reason' in resolved ? resolved.reason : null,
  ]);
}

/**
 * `context` names what the preview is for (a drive or a conversation); null means nothing to wait for.
 * Nothing is sent before a source has been shown, so nothing is held either. After that the preview is
 * read again on every wallet, credit and preference event. Send stays pressable during such a read,
 * because a press on a disabled button is lost, and the composer holds it.
 */
export function useSendGate(context: string | null, preview: SpendPreview): SendGate {
  const [shown, setShown] = useState<{ context: string; payer: string } | null>(null);
  const current = context !== null && preview.spend ? payerOf(context, preview.spend.resolved) : null;
  const chosen = context !== null && preview.chosen ? payerOf(context, preview.chosen) : null;
  const known = current ?? chosen;
  useEffect(() => {
    if (context !== null && known !== null) setShown({ context, payer: known });
  }, [context, known]);

  if (context === null) return OPEN;
  if (current !== null) return { ...OPEN, payer: current, sendRefused: preview.spend?.resolved.kind === 'refuse' };
  const isChecking = preview.isPending && !preview.error;
  if (isChecking && shown?.context === context) return { ...OPEN, sendWaits: true, payer: shown.payer };
  return { ...OPEN, sendDisabled: true, isFindingPayer: isChecking };
}
