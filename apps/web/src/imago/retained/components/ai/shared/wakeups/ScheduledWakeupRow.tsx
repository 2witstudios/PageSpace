'use client';

import React from 'react';
import { AlarmClock, Eye, Loader2, MoonStar, X } from 'lucide-react';
import { Button } from '@/imago/retained/components/ui/button';
import { Badge } from '@/imago/retained/components/ui/badge';
import { cn } from '@/imago/retained/lib/utils';
import { wakeupScheduleText } from '@/imago/retained/lib/wakeups/wakeup-display';
import type { WakeupListItem } from '@/imago/retained/lib/wakeups/wakeup-shared';

interface ScheduledWakeupRowProps {
  item: WakeupListItem;
  now: Date;
  onCancel: (item: WakeupListItem) => void;
  cancelling?: boolean;
  /** Shown under the prompt: the conversation it resumes, as a link or text. */
  conversation?: React.ReactNode;
  className?: string;
}

/** One pending wakeup or active watch: what, when, where, who set it, and Cancel. */
export function ScheduledWakeupRow({ item, now, onCancel, cancelling = false, conversation, className }: ScheduledWakeupRowProps) {
  const Icon = item.kind === 'watch' ? Eye : AlarmClock;
  return (
    <div data-testid="scheduled-wakeup-row" data-wakeup-id={item.id} className={cn('flex items-start gap-3 py-2.5', className)}>
      <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
        <Icon className="h-4 w-4" aria-hidden="true" />
      </div>
      <div className="min-w-0 flex-1 space-y-1">
        <p className="line-clamp-2 text-sm text-foreground [overflow-wrap:anywhere]">{item.prompt}</p>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span>{item.kind === 'watch' && item.watchTarget ? `${item.watchTarget} · ` : ''}{wakeupScheduleText(item, { now })}</span>
          {item.createdBy === 'dream' ? (
            <Badge variant="secondary" className="gap-1 px-1.5 py-0 text-[11px] font-normal">
              <MoonStar className="h-3 w-3" aria-hidden="true" />
              From a dream
            </Badge>
          ) : (
            <Badge variant="outline" className="px-1.5 py-0 text-[11px] font-normal">Set by the agent</Badge>
          )}
          {item.status === 'firing' && (
            <Badge variant="outline" className="px-1.5 py-0 text-[11px] font-normal">Delivering…</Badge>
          )}
        </div>
        {conversation && <div className="text-xs">{conversation}</div>}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-destructive"
        onClick={() => onCancel(item)}
        disabled={cancelling}
        aria-label={`Cancel ${item.kind === 'watch' ? 'watch' : 'wakeup'}: ${item.prompt}`}
      >
        {cancelling ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <X className="h-3.5 w-3.5" aria-hidden="true" />}
        Cancel
      </Button>
    </div>
  );
}
