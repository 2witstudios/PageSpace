/**
 * Why a Zoom transcript has no AI summary or action items (#3572).
 *
 * process-webhook records the reason on the page's "created" activity entry; a document shows it under its title. It
 * stays out of the page's text, so nothing that reads or summarises the transcript takes it for part of the meeting.
 */
import { db } from '@pagespace/db/db';
import { and, asc, eq } from '@pagespace/db/operators';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import type { GateReason } from '@pagespace/lib/billing/credit-core';
import { automationSkipCopy } from '@pagespace/lib/billing/spend-refusal-copy';
import type { SkipReason } from '@pagespace/lib/billing/wallet-core';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { DRIVE_TRASHED_TRIGGER_REASON } from '@pagespace/lib/permissions/automation-ownership';

/** Every reason process-webhook skips the AI calls for. */
export type SummarySkipReason = GateReason | 'gate_error' | 'no_drive_wallet' | typeof DRIVE_TRASHED_TRIGGER_REASON;

/** The reasons that are not about paying. Keyed, so a new one does not compile until it has words. */
const OWN_COPY: Record<Exclude<SummarySkipReason, GateReason | SkipReason>, string> = {
  gate_error: "Skipped: we couldn't check the credits for it.",
  [DRIVE_TRASHED_TRIGGER_REASON]: 'Skipped: this drive was in the trash when the recording was ready.',
};

const hasOwnCopy = (reason: string): reason is keyof typeof OWN_COPY => Object.prototype.hasOwnProperty.call(OWN_COPY, reason);

/** The line a transcript shows for what its "created" entry recorded, or null when nothing was skipped. */
export function summarySkippedText(metadata: unknown): string | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  const { source, aiEnrichmentSkipped: reason, aiEnrichmentRefusal: refusal } = metadata as Record<string, unknown>;
  if (source !== 'zoom_transcript' || typeof reason !== 'string') return null;
  const why = hasOwnCopy(reason)
    ? OWN_COPY[reason]
    : automationSkipCopy({
        reason: typeof refusal === 'string' ? refusal : reason,
        walletLabel: null,
        creatorName: 'the person who connected Zoom',
        orgName: null,
      });
  return `No AI summary or action items. ${why}`;
}

/** `summarySkippedText` for a page. Never throws: a page opens without the line rather than not at all. */
export async function findSummarySkipped(pageId: string): Promise<string | null> {
  try {
    const [created] = await db
      .select({ metadata: activityLogs.metadata })
      .from(activityLogs)
      .where(and(eq(activityLogs.pageId, pageId), eq(activityLogs.operation, 'create')))
      .orderBy(asc(activityLogs.timestamp))
      .limit(1);
    return summarySkippedText(created?.metadata);
  } catch (error) {
    loggers.api.warn('Could not read why a transcript has no summary', { pageId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
