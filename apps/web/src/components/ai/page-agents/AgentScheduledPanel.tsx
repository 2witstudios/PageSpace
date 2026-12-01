'use client';

import React, { useState } from 'react';
import { AlarmClock, Loader2, MessageSquare } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ScheduledWakeupRow } from '@/components/ai/shared/wakeups/ScheduledWakeupRow';
import { useWakeups } from '@/components/ai/shared/wakeups/useWakeups';
import type { WakeupListItem } from '@/lib/wakeups/wakeup-shared';

interface AgentScheduledPanelProps {
  pageId: string;
  driveId: string;
  /** Open a conversation in this view. Without it, the link navigates to the agent page with that conversation. */
  onOpenConversation?: (conversationId: string) => void;
}

/**
 * Agent settings → Scheduled: every wakeup and watch this agent has set for the
 * signed-in person — what it will do, when it fires (or what it watches), the
 * conversation it resumes, and whether the agent or a dream set it — each with
 * Cancel.
 */
export function AgentScheduledPanel({ pageId, driveId, onOpenConversation }: AgentScheduledPanelProps) {
  const { items, isLoading, error, cancel } = useWakeups({ agentPageId: pageId });
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const now = new Date();

  const handleCancel = async (item: WakeupListItem) => {
    setCancellingId(item.id);
    await cancel(item);
    setCancellingId(null);
  };

  const conversationLink = (item: WakeupListItem) => {
    const title = item.conversationTitle?.trim() || 'Untitled conversation';
    const content = (
      <>
        <MessageSquare className="h-3 w-3" aria-hidden="true" />
        <span className="truncate">{title}</span>
      </>
    );
    const className = 'inline-flex max-w-full items-center gap-1 text-primary hover:underline';
    return onOpenConversation ? (
      <button type="button" className={className} onClick={() => onOpenConversation(item.conversationId)}>
        {content}
      </button>
    ) : (
      <a className={className} href={`/dashboard/${driveId}/${pageId}?conversationId=${encodeURIComponent(item.conversationId)}`}>
        {content}
      </a>
    );
  };

  return (
    <Card data-testid="agent-scheduled-panel">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <AlarmClock className="h-4 w-4" aria-hidden="true" />
          Scheduled
        </CardTitle>
        <CardDescription>
          Wakeups and watches this agent has set for you. Each one picks up the conversation it was set in: a wakeup at
          its time, a watch when what it watches changes.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Loading…
          </div>
        ) : error ? (
          <p className="py-4 text-sm text-destructive">Could not load scheduled wakeups. Refresh to try again.</p>
        ) : items.length === 0 ? (
          <div className="rounded-md border border-dashed border-border px-4 py-6 text-center">
            <p className="text-sm font-medium">Nothing scheduled</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Ask the agent to &ldquo;check back tomorrow at 9&rdquo; or &ldquo;watch this page and tell me what changes&rdquo;, and it shows up here.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-border">
            {items.map((item) => (
              <ScheduledWakeupRow
                key={item.id}
                item={item}
                now={now}
                onCancel={(target) => void handleCancel(target)}
                cancelling={cancellingId === item.id}
                conversation={conversationLink(item)}
              />
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
