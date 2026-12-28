/**
 * Which transcript in Zoom's list of a meeting's recordings belongs to which recording (#3579).
 *
 * A meeting recorded, stopped and recorded again has two transcripts. An event names those that are ready, sometimes
 * including ones an earlier event named. Its files and the ones Zoom's API lists carry the same `id` and
 * `recording_start`.
 */
import { zoomEventKey } from './event-once';
import type { ZoomWebhookEvent } from './webhook-trigger-executor';
import type { ZoomRecordingFile } from './zoom-api-client';

/** A transcript file as the event names it. Only for finding Zoom's own entry: its download link is never used. */
interface NamedTranscript {
  id: string;
  recording_start?: unknown;
}

/** One recording an event is about. */
export interface EventRecording {
  /** The same in every event that names this transcript, whatever else the event names. */
  recordingKey: string;
  /** Null when the event names no transcript file, which Zoom's documentation doesn't allow for. */
  transcript: NamedTranscript | null;
  /** Whether the event is about this recording alone. */
  alone: boolean;
}

const isNamedTranscript = (file: unknown): file is NamedTranscript => {
  if (typeof file !== 'object' || file === null) return false;
  const { id, file_type, recording_type } = file as Record<string, unknown>;
  return typeof id === 'string' && id !== '' && (file_type === 'TRANSCRIPT' || recording_type === 'audio_transcript');
};

/** The recordings a `recording.transcript_completed` event has transcripts for, each to be filed on its own. */
export function recordingsOf(event: ZoomWebhookEvent, meetingUuid: string, files: unknown): EventRecording[] {
  const named = Array.isArray(files) ? files.filter(isNamedTranscript) : [];
  if (named.length === 0) return [{ recordingKey: zoomEventKey(event), transcript: null, alone: true }];
  return named.map((transcript) => ({
    recordingKey: zoomEventKey({ event: event.event, payload: { object: { uuid: meetingUuid, recording_files: [{ id: transcript.id }] } } }),
    transcript,
    alone: named.every(({ id }) => id === transcript.id),
  }));
}

const instant = (time: unknown): number | null => {
  const ms = typeof time === 'string' ? Date.parse(time) : NaN;
  return Number.isNaN(ms) ? null : ms;
};

/**
 * Zoom's own entry for the transcript an event names: the one with its id, else the one whose recording started at the
 * same moment. With neither to go by, a meeting's only transcript is it if the event names no other. Otherwise undefined: nothing on a page would
 * show that it holds another recording's words, so no page is the safer outcome.
 */
export function findTranscript(listed: ZoomRecordingFile[], { transcript: named, alone }: Omit<EventRecording, 'recordingKey'>): ZoomRecordingFile | undefined {
  const transcripts = listed.filter((file) => file.file_type === 'TRANSCRIPT');
  const only = transcripts.length === 1 ? transcripts[0] : undefined;
  if (!named) return only;

  const sameId = transcripts.find((file) => file.id === named.id);
  if (sameId) return sameId;

  const start = instant(named.recording_start);
  const sameStart = transcripts.filter((file) => start !== null && instant(file.recording_start) === start);
  if (sameStart.length === 1) return sameStart[0];

  const saysWhich = only && (only.id || (start !== null && instant(only.recording_start) !== null));
  return alone && !saysWhich ? only : undefined;
}
