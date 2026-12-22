'use client';

import { AlertCircle } from 'lucide-react';
import { parseTurnError, turnErrorMessage } from '@/imago/retained/lib/ai/shared/turn-error';

/**
 * CHAT-7: the turn ended for a reason the person can act on — e.g. context overflow, a
 * provider failure after retries, or an empty model stop. Shown in the reply, after whatever
 * work the turn did, from a code the server wrote (`data-turn-error`); the copy is ours,
 * never the server's or a provider's. Renders nothing for an unknown code or malformed payload.
 */
export function TurnErrorNotice({ data }: { data: unknown }) {
  const turnError = parseTurnError(data);
  if (turnError === null) return null;
  return (
    <div
      data-testid="turn-error-notice"
      className="mt-1 inline-flex w-fit items-start gap-1.5 rounded-md border border-destructive/20 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
    >
      <AlertCircle size={13} aria-hidden="true" className="mt-px shrink-0" />
      <span>{turnErrorMessage(turnError)}</span>
    </div>
  );
}
