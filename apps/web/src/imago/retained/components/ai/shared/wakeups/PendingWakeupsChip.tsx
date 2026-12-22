'use client';

import React, { useState } from 'react';
import { AlarmClock, Eye } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/imago/retained/components/ui/popover';
import { pendingWakeupsChipLabel } from '@/imago/retained/lib/wakeups/wakeup-display';
import type { WakeupListItem } from '@/imago/retained/lib/wakeups/wakeup-shared';
import { useWakeups } from './useWakeups';
import { ScheduledWakeupRow } from './ScheduledWakeupRow';

interface PendingWakeupsChipProps {
  conversationId: string;
  /** The agent's display name ("Imago will check back Thu 09:00"). */
  agentName: string;
  /** Re-read when this changes — pass the message count so a freshly scheduled wakeup appears. */
  revalidateOn?: unknown;
}

/**
 * Above the composer: this conversation's pending wakeups and watches, as one
 * chip ("Imago will check back Thu 09:00 · +1 more"). Opens a list where each
 * can be cancelled. Renders nothing when none are pending.
 */
export function PendingWakeupsChip({ conversationId, agentName, revalidateOn }: PendingWakeupsChipProps) {
  const { items, cancel } = useWakeups({ conversationId }, { revalidateOn });
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const now = new Date();
  const label = pendingWakeupsChipLabel(agentName, items, { now });
  if (!label) return null;

  const onlyWatches = items.every((item) => item.kind === 'watch');
  const Icon = onlyWatches ? Eye : AlarmClock;

  const handleCancel = async (item: WakeupListItem) => {
    setCancellingId(item.id);
    await cancel(item);
    setCancellingId(null);
    if (items.length <= 1) setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="pending-wakeups-chip"
          className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-muted/60 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={`${label}. Show scheduled wakeups`}
        >
          <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{label}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-0">
        <div className="border-b border-border px-3 py-2">
          <p className="text-sm font-medium">Scheduled in this conversation</p>
          <p className="text-xs text-muted-foreground">{agentName} picks the conversation back up at these times. Cancel any you no longer need.</p>
        </div>
        <div className="max-h-72 divide-y divide-border overflow-y-auto px-3">
          {items.map((item) => (
            <ScheduledWakeupRow
              key={item.id}
              item={item}
              now={now}
              onCancel={(target) => void handleCancel(target)}
              cancelling={cancellingId === item.id}
            />
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
