'use client';

import { useEffect, useState } from 'react';
import type { SurfaceDecision } from '@pagespace/lib/billing/spend-surface';

/** What a composer needs to know about who pays before it sends (JOURNEYS-2). */
export interface SendGate {
  /** The source could not be found: nothing can be sent. */
  sendDisabled: boolean;
  /** The source is being found, for the first time or again: a send waits for the answer. */
  sendWaits: boolean;
  /**
   * Who pays, as last shown to or chosen by the person; null before the first answer. A waiting send
   * goes only when the check gives this same payer, or, with none shown yet, the first one found.
   */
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

const OPEN: SendGate = { sendDisabled: false, sendWaits: false, payer: null, sendRefused: false };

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
 * The preview is read first when a chat opens, and again on every wallet, credit and preference event.
 * Send stays pressable during a read, because a press on a disabled button is lost, and the composer holds it.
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
  if (current !== null) return { sendDisabled: false, sendWaits: false, payer: current, sendRefused: preview.spend?.resolved.kind === 'refuse' };
  if (preview.isPending && !preview.error) return { sendDisabled: false, sendWaits: true, payer: shown?.context === context ? shown.payer : null, sendRefused: false };
  return { sendDisabled: true, sendWaits: false, payer: null, sendRefused: false };
}
