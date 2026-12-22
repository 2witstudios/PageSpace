'use client';

import { AiUsageMonitor } from '@/imago/retained/components/ai/shared/AiUsageMonitor';
import { PlanChip } from '@/imago/retained/components/ai/shared/PlanChip';
import { TasksDropdown } from '@/imago/retained/components/ai/shared/TasksDropdown';
import { PendingWakeupsChip } from '@/imago/retained/components/ai/shared/wakeups/PendingWakeupsChip';
import { useDisplayPreferences } from '@/imago/retained/hooks/useDisplayPreferences';
import { useRenderedMessages } from '@/imago/retained/hooks/useRenderedMessages';
import { RetainedSurface } from '@/imago/retained-adapters/retained-provider';

/**
 * The 28px row above the spend strip (IMC-2.10): the conversation's plan, its
 * tasks, its pending wakeups (SLP-1.4: "Imago will check back Thu 09:00") and its context usage. Each retained chip renders nothing when it has
 * nothing to show, so the row collapses with `empty:hidden` rather than
 * showing an empty bar.
 */
export const chipsRowClass = 'mx-2 flex h-spend-strip flex-none items-center gap-2 px-1 text-xs text-ink-muted empty:hidden';

export type ChipsRowProps = {
  readonly conversationId: string | null;
  /** The agent page the conversation belongs to; keys its live stream. Null on the global route. */
  readonly agentId: string | null;
  /** The drive the tasks' assignee picker falls back to. */
  readonly driveId?: string;
  /** Who will check back, as the wakeups chip names them. */
  readonly agentName?: string;
};

export function ChipsRow({ conversationId, agentId, driveId, agentName = 'Imago' }: ChipsRowProps) {
  const { preferences } = useDisplayPreferences();
  // The same message cache the chat renders from, so the tasks follow the live turn.
  const messages = useRenderedMessages(agentId ?? '', conversationId).map((rendered) => rendered.message);
  return (
    <RetainedSurface fill={false}>
      <div className={chipsRowClass}>
        <PlanChip conversationId={conversationId} messages={messages} />
        <TasksDropdown messages={messages} driveId={driveId} />
        {conversationId && <PendingWakeupsChip conversationId={conversationId} agentName={agentName} revalidateOn={messages.length} />}
        {/* compact: the full usage card is taller than the 28px row and would cover the thread above it. */}
        {preferences.showTokenCounts && <AiUsageMonitor conversationId={conversationId} compact />}
      </div>
    </RetainedSurface>
  );
}
