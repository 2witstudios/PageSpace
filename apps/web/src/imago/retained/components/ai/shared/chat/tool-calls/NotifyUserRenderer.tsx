'use client';

import React, { memo } from 'react';
import { BellRing, BellOff, Moon, Check } from 'lucide-react';
import { cn } from '@/imago/retained/lib/utils';

interface NotifyUserRendererProps {
  title?: string;
  message?: string;
  status?: string;
  reason?: string;
  releaseAt?: string;
  className?: string;
}

function releaseLabel(releaseAt: string | undefined): string {
  if (!releaseAt) return 'when your quiet hours end';
  const when = new Date(releaseAt);
  if (Number.isNaN(when.getTime())) return 'when your quiet hours end';
  return `at ${when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

/** The status line, in the reader's terms: they are the person the agent notified. */
export function notifyUserStatusLine(status?: string, reason?: string, releaseAt?: string): { label: string; tone: 'sent' | 'held' | 'skipped' } {
  if (status === 'delivered') return { label: 'Sent to you', tone: 'sent' };
  if (status === 'held') return { label: `Quiet hours: you'll be notified ${releaseLabel(releaseAt)}`, tone: 'held' };
  if (reason === 'opted_out') return { label: 'Not sent: agent messages are off in your notification settings', tone: 'skipped' };
  if (reason === 'daily_cap') return { label: "Not sent: today's agent-message limit was reached", tone: 'skipped' };
  return { label: 'Not sent', tone: 'skipped' };
}

/**
 * NotifyUserRenderer — a notify_user call (SLP-2.2): what the agent sent you, and whether it went
 * out now, is waiting for your quiet hours to end, or was not sent (and why). The reply itself is
 * the assistant message around this card.
 */
export const NotifyUserRenderer: React.FC<NotifyUserRendererProps> = memo(function NotifyUserRenderer({
  title,
  message,
  status,
  reason,
  releaseAt,
  className,
}) {
  const line = notifyUserStatusLine(status, reason, releaseAt);
  const Icon = line.tone === 'sent' ? BellRing : line.tone === 'held' ? Moon : BellOff;
  return (
    <div className={cn('rounded-lg border bg-card overflow-hidden my-2 shadow-sm', className)}>
      <div className="flex items-center gap-2 px-3 py-2 bg-muted/30 border-b">
        <Icon className="h-4 w-4 text-muted-foreground shrink-0" aria-hidden="true" />
        <span className="text-sm font-medium">Notification</span>
        <span
          className={cn(
            'ml-auto flex items-center gap-1 text-xs shrink-0',
            line.tone === 'sent' && 'text-green-700 dark:text-green-400',
            line.tone === 'held' && 'text-amber-700 dark:text-amber-400',
            line.tone === 'skipped' && 'text-muted-foreground',
          )}
        >
          {line.tone === 'sent' && <Check className="h-3 w-3" aria-hidden="true" />}
          {line.label}
        </span>
      </div>
      {(title || message) && (
        <div className="px-3 py-2 space-y-0.5">
          {title && <p className="text-sm font-medium">{title}</p>}
          {message && <p className="text-sm text-muted-foreground whitespace-pre-wrap">{message}</p>}
        </div>
      )}
    </div>
  );
});
