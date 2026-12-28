/**
 * Zoom may deliver an event more than once (#3575). Each recording is filed once and starts each workflow once.
 *
 * What was already done is read from the records the work itself leaves: the transcript page's "created" activity entry,
 * and the workflow run, whose id is derived from the event. A delivery that failed earlier leaves neither, so the next
 * one does the work. Deliveries of the same event take turns under an advisory lock, so two at once see the same.
 */
import { createHash } from 'node:crypto';
import { withBlockingAdvisoryLock, type WithAdvisoryLockResult } from '@pagespace/db/advisory-lock';
import { db, getAdvisoryLockPool, getZoomRecordingLockPool } from '@pagespace/db/db';
import { and, eq, gte, sql } from '@pagespace/db/operators';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import type { ZoomWebhookEvent } from './webhook-trigger-executor';

/** How long a delivery waits for another of the same recording, which may be waiting for the AI calls. */
const RECORDING_WAIT_MS = 5 * 60_000;
/** Pause before asking again for a lock connection: the pool is full, or the database is briefly away. */
const LOCK_RETRY_MS = 1_000;
/** How long a run waits for another delivery to check for, gate and record the same run. */
const RUN_WAIT_MS = 15_000;
const DAY_MS = 86_400_000;

const fieldsOf = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

/**
 * The same for every delivery of an event, and different for any other. A meeting can have several recordings, so a
 * recording event is known by its meeting and its files; any other event by its meeting and when it happened.
 */
export function zoomEventKey({ event, event_ts, payload }: ZoomWebhookEvent): string {
  const { uuid, recording_files } = fieldsOf(fieldsOf(payload).object);
  const fileIds = (Array.isArray(recording_files) ? recording_files : [])
    .map((file: unknown) => fieldsOf(file).id)
    .filter((id): id is string => typeof id === 'string' && id !== '')
    .sort();
  const occurrence = typeof uuid === 'string' && uuid !== '' ? [uuid, fileIds.length > 0 ? fileIds : event_ts ?? null] : payload;
  return createHash('sha256').update(JSON.stringify([event, occurrence])).digest('hex');
}

/** An id that is always the same for `seed`, shaped like any other: a letter, then lowercase letters and digits. */
const idFrom = (seed: string): string => `z${createHash('sha256').update(seed).digest('hex').slice(0, 31)}`;

/** The id of a recording's transcript page, so the database itself refuses a second one. */
export const transcriptPageId = (userId: string, recordingKey: string): string => idFrom(`${userId}:${recordingKey}`);

/**
 * Whether the person's Zoom connection already filed this recording. The entry outlives the page, so a transcript they
 * deleted stays deleted. A page can't be older than its meeting, which keeps the search to the entries since then.
 */
export async function recordingFiled(userId: string, recordingKey: string, meetingStart: Date): Promise<boolean> {
  const [filed] = await db
    .select({ id: activityLogs.id })
    .from(activityLogs)
    .where(and(
      eq(activityLogs.userId, userId),
      gte(activityLogs.timestamp, new Date(meetingStart.getTime() - DAY_MS)),
      eq(activityLogs.operation, 'create'),
      sql`${activityLogs.metadata}->>'recordingKey' = ${recordingKey}`,
    ))
    .limit(1);
  return filed !== undefined;
}

/**
 * Runs `file` while no other delivery files the same recording. A full lock pool is waited out like a busy lock: Zoom
 * was already told the delivery arrived and won't send it again, so giving up would lose the transcript.
 */
export async function inRecordingTurn(
  userId: string,
  recordingKey: string,
  file: (lock: AbortSignal) => Promise<void>,
): Promise<WithAdvisoryLockResult<void>> {
  const deadline = Date.now() + RECORDING_WAIT_MS;
  for (;;) {
    const turn = await withBlockingAdvisoryLock(
      getZoomRecordingLockPool(), `zoom-recording:${userId}:${recordingKey}`, file, { timeoutMs: deadline - Date.now() },
    );
    if (turn.outcome !== 'connection_error' || Date.now() >= deadline) return turn;
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
}

/** A run that is recorded under `runId`. `onClaimed` is called once that record exists. */
export interface ClaimedOnce {
  readonly runId: string;
  readonly onClaimed: () => void;
}

/**
 * Starts a trigger's run for an event unless an earlier delivery's run is on record, and returns null if one is. The
 * turn lasts until the run is on record, not until it ends, so a repeat reserves no credits and waits for no model.
 * Rejects, starting nothing, when that can't be checked.
 */
export async function runOncePerEvent<T>(
  triggerId: string,
  event: ZoomWebhookEvent,
  start: (once: ClaimedOnce) => Promise<T>,
): Promise<T | null> {
  const runId = idFrom(`${triggerId}:${zoomEventKey(event)}`);
  const turn = await withBlockingAdvisoryLock(
    getAdvisoryLockPool(),
    `zoom-run:${runId}`,
    async (): Promise<{ run: Promise<T> } | null> => {
      const [recorded] = await db.select({ id: workflowRuns.id }).from(workflowRuns).where(eq(workflowRuns.id, runId));
      if (recorded) return null;
      let onClaimed = (): void => {};
      const claimed = new Promise<void>((resolve) => { onClaimed = resolve; });
      const run = start({ runId, onClaimed });
      await Promise.race([claimed, run.then(() => {}, () => {})]);
      return { run };
    },
    { timeoutMs: RUN_WAIT_MS },
  );
  if (turn.outcome === 'connection_error') throw new Error('Could not check whether this event already ran', { cause: turn.error });
  if (turn.outcome === 'lock_busy') throw new Error('Could not check in time whether this event already ran');
  return turn.result ? turn.result.run : null;
}
