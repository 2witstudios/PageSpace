'use client';

import { AlertCircle, CirclePause } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { isStoppedEarlyReason, parseTurnError, turnErrorMessage } from '@/lib/ai/shared/turn-error';
import { useContinueTurn } from './ContinueTurnContext';

/**
 * CHAT-7: the turn ended for a reason the person can act on — e.g. context overflow, a
 * provider failure after retries, or an empty model stop. Shown in the reply, after whatever
 * work the turn did, from a code the server wrote (`data-turn-error`); the copy is ours,
 * never the server's or a provider's. Renders nothing for an unknown code or malformed payload.
 *
 * A turn cut short (#3317) is not a failure: it reads as a pause, and offers to continue when
 * it is the last thing in a live chat.
 */
export function TurnErrorNotice({ data, messageId }: { data: unknown; messageId?: string }) {
  const onContinue = useContinueTurn(messageId);
  const turnError = parseTurnError(data);
  if (turnError === null) return null;
  if (isStoppedEarlyReason(turnError.code)) {
    return (
      <div
        data-testid="turn-error-notice"
        className="mt-1 inline-flex w-fit items-center gap-1.5 rounded-md border border-border bg-muted px-2.5 py-1 text-xs text-muted-foreground"
      >
        <CirclePause size={13} aria-hidden="true" className="shrink-0" />
        <span>{turnErrorMessage(turnError)}</span>
        {onContinue && (
          <Button variant="link" size="sm" className="h-6 px-1 text-xs" onClick={onContinue}>
            Continue
          </Button>
        )}
      </div>
    );
  }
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
