import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { zoomConnections, type ZoomConnection } from '@pagespace/db/schema/zoom';
import { CREDIT_HOLD_ESTIMATE_CENTS } from '@pagespace/lib/billing/credit-pricing';
import type { SpendRefusal } from '@pagespace/lib/billing/credit-gate';
import { errorLogFields } from '@pagespace/lib/logging/error-cause';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { pageService } from '@/services/api';
import { acquireUserCreditHold } from '@/lib/ai/core/user-credit-hold';
import { automationRunUnreserved, automationSpend } from '@pagespace/lib/billing/spend-target';
import { lookupDriveBillingFacts } from '@pagespace/lib/billing/sandbox-payer';
import { encodeAutomationRef } from '@pagespace/lib/billing/automation-attribution';
import { isBillingEnabled } from '@pagespace/lib/deployment-mode';
import { getRecordings, downloadTranscript } from './zoom-api-client';
import { getValidZoomAccessToken } from './token-refresh';
import { parseVtt, vttToHtml } from './parse-vtt';
import { buildDocumentHtml, type ActionItem } from './build-document';
import { generateTranscriptSummary } from './generate-summary';
import { extractActionItems } from './extract-action-items';
import { inRecordingTurn, recordingFiled, transcriptPageId } from './event-once';
import { findTranscript, recordingsOf, type EventRecording } from './recording-transcripts';
import type { SummaryFailures, SummarySkipReason } from './summary-skipped';
import { automationActor, inDrives } from '@pagespace/lib/permissions/access-actor';
import { DRIVE_TRASHED_TRIGGER_REASON } from '@pagespace/lib/permissions/automation-ownership';
import { findDriveTrashedReason } from '@pagespace/lib/services/trashed-drive-workflows';

interface ZoomTranscriptPayload {
  event: string;
  event_ts?: unknown;
  payload: {
    account_id: string;
    object: {
      uuid: string;
      host_id: string;
      host_email: string;
      topic: string;
      start_time: string;
      duration: number;
      recording_files?: unknown;
    };
  };
}

export async function processZoomWebhook(
  body: unknown,
  preResolvedConnection?: ZoomConnection,
): Promise<void> {
  const event = body as ZoomTranscriptPayload;

  if (event?.event !== 'recording.transcript_completed') return;

  if (!event.payload?.account_id || !event.payload?.object) {
    loggers.api.warn('Zoom webhook: malformed recording.transcript_completed payload');
    return;
  }

  const { account_id } = event.payload;
  const { host_id } = event.payload.object;

  // The webhook route resolves the connection once and shares it with both
  // handlers; fall back to a self-contained lookup for direct callers/tests.
  // Match the specific host user — host_id is the Zoom user ID of who ran the
  // meeting. Using both host_id and account_id prevents cross-account collision.
  const connection = preResolvedConnection ?? await db.query.zoomConnections.findFirst({
    where: and(
      eq(zoomConnections.zoomUserId, host_id),
      eq(zoomConnections.zoomAccountId, account_id),
    ),
  });

  if (!connection) {
    loggers.api.warn('Zoom webhook: no connection found for host', { host_id, account_id });
    return;
  }

  if (!connection.targetDriveId) {
    loggers.api.warn('Zoom webhook: connection has no target drive configured', {
      userId: connection.userId,
    });
    return;
  }

  if (connection.status !== 'active') {
    loggers.api.warn('Zoom webhook: connection is not active', {
      userId: connection.userId,
      status: connection.status,
    });
    return;
  }

  // Zoom may deliver a recording again, on its own or beside another one of the meeting: the first delivery to file it is
  // the only one that does any of the work.
  const { object } = event.payload;
  for (const recording of recordingsOf(event, object.uuid, object.recording_files)) {
    const target = { connection, targetDriveId: connection.targetDriveId, ...recording };
    try {
      await takeTurn(target, (lock) => fileRecording(object, target, lock));
    } catch (error) {
      // The meeting's other recordings are still filed.
      loggers.api.error('Zoom webhook: recording not filed', { userId: connection.userId, ...errorLogFields(error) });
    }
  }
}

interface RecordingTarget extends EventRecording {
  connection: ZoomConnection;
  targetDriveId: string;
}

/** Runs `file` when no other delivery of the recording is at work, and logs it if that never comes. */
async function takeTurn({ connection, recordingKey }: RecordingTarget, file: (lock: AbortSignal) => Promise<void>): Promise<void> {
  const turn = await inRecordingTurn(connection.userId, recordingKey, file);
  if (turn.outcome !== 'acquired') {
    loggers.api.error('Zoom webhook: recording not filed, its turn never came', {
      userId: connection.userId,
      outcome: turn.outcome,
      ...(turn.outcome === 'connection_error' ? errorLogFields(turn.error) : {}),
    });
  }
}

/**
 * Files one recording's transcript page, unless an earlier delivery did. `lock` aborts if its connection drops, when
 * another delivery could take the turn. There may be no other, so the work isn't abandoned: it waits for a new turn.
 */
async function fileRecording(
  recording: ZoomTranscriptPayload['payload']['object'],
  target: RecordingTarget,
  lock: AbortSignal,
): Promise<void> {
  const { uuid: meetingUuid, host_email, topic, start_time, duration } = recording;
  const { connection, targetDriveId, recordingKey, transcript, alone } = target;
  const alreadyFiled = async (): Promise<boolean> => {
    const filed = await recordingFiled(connection.userId, recordingKey, new Date(start_time));
    if (filed) loggers.api.info('Zoom webhook: recording already filed', { userId: connection.userId, meetingUuid });
    return filed;
  };
  if (await alreadyFiled()) return;

  const tokenResult = await getValidZoomAccessToken(connection.userId);
  if (!tokenResult.success) {
    loggers.api.warn('Zoom webhook: could not obtain valid access token', {
      userId: connection.userId,
      error: tokenResult.error,
      requiresReauth: tokenResult.requiresReauth,
    });
    return;
  }
  const { accessToken } = tokenResult;

  // Re-fetch recording details from Zoom API using the meeting UUID from the verified event.
  // We never use download_url directly from the webhook payload — zero-trust.
  const recordingsResult = await getRecordings(accessToken, meetingUuid);
  if (!recordingsResult.success) {
    loggers.api.error('Zoom webhook: failed to fetch recordings from API', {
      error: recordingsResult.error,
      requiresReauth: recordingsResult.requiresReauth,
      userId: connection.userId,
    });
    return;
  }

  const transcriptFile = findTranscript(recordingsResult.data.recording_files, { transcript, alone });
  if (!transcriptFile) {
    loggers.api.warn("Zoom webhook: the recording's transcript is not in the recordings response", {
      userId: connection.userId,
      meetingUuid,
      transcriptId: transcript?.id,
      listed: recordingsResult.data.recording_files.filter((f) => f.file_type === 'TRANSCRIPT').length,
    });
    return;
  }

  // Download VTT using Bearer auth — token never appears in URL
  const downloadResult = await downloadTranscript(accessToken, transcriptFile.download_url);
  if (!downloadResult.success) {
    loggers.api.error('Zoom webhook: failed to download transcript', {
      error: downloadResult.error,
      userId: connection.userId,
    });
    return;
  }

  const vttText = downloadResult.data;

  // Parse VTT and extract plain text for AI calls
  const segments = parseVtt(vttText);
  const transcriptHtml = connection.includeTranscript ? vttToHtml(segments) : '';
  const plainText = segments.map((s) => `${s.speaker}: ${s.text}`).join('\n');

  // Nothing is paid for yet: start over in a new turn.
  if (lock.aborted) return takeTurn(target, (next) => fileRecording(recording, target, next));

  // AI enrichment (fail-safe — never blocks page creation). It passes the credit
  // gate first; a refusal still creates the page, just without the summary/action
  // items, and records why. A webhook trigger has no person present (SPEND-6), so
  // it spends the DESTINATION drive's wallet only, run as the connection's owner —
  // never anyone's own credits, on an org drive or a personal one.
  const enrichment = await enrichTranscript(connection, targetDriveId, plainText);
  const { summary, actionItems } = enrichment;

  const html = buildDocumentHtml(
    { topic, startTime: start_time, duration, hostEmail: host_email },
    { summary, actionItems, transcriptHtml }
  );

  // Title: YYYY-MM-DD — Topic
  const datePrefix = new Date(start_time).toISOString().slice(0, 10);
  const title = `${datePrefix} — ${topic}`;

  const createTranscriptPage = async (): Promise<void> => {
    const result = await pageService.createPage(
      // A recording webhook files the page as the connection owner, an automation confined to its target drive (D-OW-34, D-OW-62).
      automationActor(connection.userId, 'zoom-recording', inDrives(targetDriveId)),
      {
        title,
        type: 'DOCUMENT',
        driveId: targetDriveId,
        parentId: connection.targetFolderId ?? null,
        content: html,
        contentMode: 'html',
      },
      {
        pageId: transcriptPageId(connection.userId, recordingKey),
        context: {
          metadata: {
            source: 'zoom_transcript',
            meetingUuid,
            recordingKey,
            ...(enrichment.failures ? { aiEnrichmentFailed: enrichment.failures } : {}),
            ...(enrichment.skippedReason ? { aiEnrichmentSkipped: enrichment.skippedReason } : {}),
            ...(enrichment.skippedRefusal ? { aiEnrichmentRefusal: enrichment.skippedRefusal } : {}),
          },
        },
      }
    ).catch(async (error: unknown) => {
      // The lock was lost while two deliveries were writing: the page's id let only one through.
      if (await alreadyFiled()) return null;
      throw error;
    });
    if (!result) return;

    if (!result.success) {
      loggers.api.error('Zoom webhook: failed to create transcript page', {
        error: result.error,
        userId: connection.userId,
        topic,
      });
      return;
    }

    loggers.api.info('Zoom transcript page created', {
      userId: connection.userId,
      pageId: result.page.id,
      title,
      meetingUuid,
    });
  };

  if (lock.aborted) {
    await takeTurn(target, async () => { if (!(await alreadyFiled())) await createTranscriptPage(); });
    return;
  }
  await createTranscriptPage();
}

interface TranscriptEnrichment {
  summary: string;
  actionItems: ActionItem[];
  /** Set when a call that ran gave nothing back. The page says so, as it does for a skip. */
  failures?: SummaryFailures;
  /**
   * Set when the credit gate refused the enrichment calls, could not be checked, or
   * reserved no drive wallet for them (SPEND-6, fail closed), and when the drive is in the trash.
   */
  skippedReason?: SummarySkipReason;
  /** Why a named source refused, when it did — e.g. source_cap_reached once the connection owner's cap is spent ([D-OW-34]). */
  skippedRefusal?: SpendRefusal['reason'];
}

/**
 * Run the enabled AI enrichment calls behind ONE credit hold, sized for how many
 * model calls will run. skipDailyCap: server-triggered by Zoom, not interactive
 * fan-out — the same bound the Zoom/calendar trigger executors use. Each helper
 * debits its own real usage on the wallet the hold reserved, so the hold is
 * released exactly once when they settle, whether they succeeded or not.
 *
 * SPEND-6: the enrichment is a trigger with no person present, so it spends the destination
 * drive's wallet only (automationSpend), run on behalf of the connection's owner, whose caps
 * bind it ([D-OW-34]) — on an org drive and on a personal drive alike, exactly as a workflow
 * does. Empty, paused or missing, it is skipped (the lead is told) before any model call; it
 * never falls to anyone's own credits. A drive in the trash spends nothing either: its page is
 * still filed, and is there when the drive is restored.
 */
async function enrichTranscript(
  connection: ZoomConnection,
  targetDriveId: string,
  plainText: string,
): Promise<TranscriptEnrichment> {
  const aiCalls = Number(connection.includeAiSummary) + Number(connection.includeActionItems);
  if (aiCalls === 0) return { summary: '', actionItems: [] };

  // A gate that cannot be checked (DB outage, lock timeout) must not block the
  // page either: skip the enrichment — no model call, no charge — and say why.
  const billing = { userId: connection.userId, spend: automationSpend(targetDriveId) };
  let hold: Awaited<ReturnType<typeof acquireUserCreditHold>>;
  try {
    if (await findDriveTrashedReason(targetDriveId)) {
      loggers.api.info('Zoom webhook: AI enrichment skipped (drive in the trash)', { userId: connection.userId, driveId: targetDriveId });
      return { summary: '', actionItems: [], skippedReason: DRIVE_TRASHED_TRIGGER_REASON };
    }
    // A destination that vanished since the connection was set up is a gate that cannot be checked.
    if (!(await lookupDriveBillingFacts(targetDriveId))) throw new Error(`destination drive ${targetDriveId} not found`);
    hold = await acquireUserCreditHold(billing.userId, {
      spend: billing.spend,
      estCostCents: CREDIT_HOLD_ESTIMATE_CENTS * aiCalls,
      skipDailyCap: true,
    });
  } catch (err) {
    loggers.api.warn('Zoom webhook: AI enrichment skipped (credit gate failed)', {
      userId: connection.userId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { summary: '', actionItems: [], skippedReason: 'gate_error' };
  }
  if (!hold.allowed) {
    loggers.api.info('Zoom webhook: AI enrichment skipped (credit gate denied)', {
      userId: connection.userId,
      reason: hold.reason,
      refusal: hold.refusal?.reason,
    });
    return { summary: '', actionItems: [], skippedReason: hold.reason, ...(hold.refusal ? { skippedRefusal: hold.refusal.reason } : {}) };
  }

  try {
    if (automationRunUnreserved({
      billingEnabled: isBillingEnabled(),
      target: billing.spend,
      walletId: hold.walletId,
    })) {
      loggers.api.warn('Zoom webhook: AI enrichment skipped (no drive wallet reserved)', {
        userId: connection.userId,
        driveId: targetDriveId,
      });
      return { summary: '', actionItems: [], skippedReason: 'no_drive_wallet' };
    }
    // SPEND-10: listed on the drive's spend as this connection's "Zoom transcripts", not its owner's own.
    const settleOn = { driveId: targetDriveId, userId: billing.userId, walletId: hold.walletId, automationRef: encodeAutomationRef({ kind: 'zoom', connectionId: connection.id }) };
    const [summary, actionItems] = await Promise.all([
      connection.includeAiSummary ? generateTranscriptSummary(connection.userId, plainText, settleOn) : null,
      connection.includeActionItems ? extractActionItems(connection.userId, plainText, settleOn) : null,
    ]);
    const failures: SummaryFailures = {
      ...(summary?.ok === false ? { summary: summary.reason } : {}),
      ...(actionItems?.ok === false ? { actionItems: actionItems.reason } : {}),
    };
    return {
      summary: summary?.ok ? summary.value : '',
      actionItems: actionItems?.ok ? actionItems.value : [],
      ...(Object.keys(failures).length > 0 ? { failures } : {}),
    };
  } finally {
    hold.release();
  }
}
