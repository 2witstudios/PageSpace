import React from 'react';
import { AlarmClock, Eye } from 'lucide-react';
import { cn } from '@/imago/retained/lib/utils';
import { wakeupTurnLabel } from '@/imago/retained/lib/wakeups/wakeup-display';
import {
  WAKEUP_DATA_PART_TYPE,
  WAKEUP_MESSAGE_SOURCE,
  isWakeupTurnData,
  summarizeChanges,
  type WakeupTurnData,
} from '@/imago/retained/lib/wakeups/wakeup-shared';
import type { ConversationMessage } from './message-types';

/**
 * A turn an agent scheduled for itself, never one the human typed. `source` is
 * written only by the server's wakeup delivery (it is never read from a
 * request body), so it is what decides; the `data-wakeup` part only supplies
 * the label's details.
 */
export const isWakeupTurn = (message: Pick<ConversationMessage, 'source'>): boolean =>
  message.source === WAKEUP_MESSAGE_SOURCE;

export function wakeupDataOf(message: Pick<ConversationMessage, 'parts'>): WakeupTurnData | null {
  for (const part of message.parts ?? []) {
    if (part.type === WAKEUP_DATA_PART_TYPE && 'data' in part && isWakeupTurnData(part.data)) return part.data;
  }
  return null;
}

function textOf(message: Pick<ConversationMessage, 'parts'>): string {
  return (message.parts ?? [])
    .map((part) => (part.type === 'text' && 'text' in part ? part.text : ''))
    .join('')
    .trim();
}

interface WakeupTurnCardProps {
  message: ConversationMessage;
  /** The sidebar's compact layout. */
  compact?: boolean;
}

/**
 * How a delivered wakeup reads in the transcript: a labelled system-style card
 * ("Scheduled wakeup — set Mon 14:02", in the viewer's timezone) with the
 * agent's own note — and, for a watch, who changed what — instead of a user
 * bubble.
 */
export function WakeupTurnCard({ message, compact = false }: WakeupTurnCardProps) {
  const data = wakeupDataOf(message);
  const now = new Date();
  const label = wakeupTurnLabel(data, { now });
  const Icon = data?.kind === 'watch' ? Eye : AlarmClock;
  const changes = data?.kind === 'watch' ? summarizeChanges(data.changes) : [];
  const body = data?.prompt ?? textOf(message);

  return (
    <div
      data-testid="wakeup-turn"
      data-role="wakeup"
      data-message-id={message.id}
      className={cn('mb-2', compact ? 'mx-0' : 'mx-2 sm:mx-8')}
    >
      <div className="rounded-lg border border-dashed border-border bg-muted/40 px-3 py-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span data-testid="wakeup-turn-label">{label}</span>
          {message.createdAt && (
            <span className="ml-auto font-normal">{new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
          )}
        </div>
        {changes.length > 0 && (
          <ul className="mt-1.5 space-y-0.5 text-xs text-foreground">
            {changes.map((line) => (
              <li key={line} className="[overflow-wrap:anywhere]">{line}</li>
            ))}
            {data && data.overflow > 0 && <li className="text-muted-foreground">…and {data.overflow} more</li>}
          </ul>
        )}
        {body && (
          <p className={cn('mt-1.5 whitespace-pre-wrap text-sm text-foreground [overflow-wrap:anywhere]', compact && 'text-xs')}>
            {data?.kind === 'watch' && <span className="text-muted-foreground">Instructions: </span>}
            {body}
          </p>
        )}
      </div>
    </div>
  );
}
