// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { zoomEventKey } from '../event-once';
import { findTranscript, recordingsOf } from '../recording-transcripts';
import type { ZoomRecordingFile } from '../zoom-api-client';

const FIRST = '2026-09-01T10:00:00Z';
const SECOND = '2026-09-01T10:30:00Z';
/** An event about one recording. */
const alone = (transcript: { id: string; recording_start?: string } | null) => ({ transcript, alone: true });
const listed = (fields: Partial<ZoomRecordingFile>): ZoomRecordingFile => ({ file_type: 'TRANSCRIPT', download_url: 'https://zoom.us/t', ...fields });

describe('recordingsOf', () => {
  const event = (recording_files: unknown) => ({ event: 'recording.transcript_completed', event_ts: 1, payload: { object: { uuid: 'm', recording_files } } });
  const of = (files: unknown) => recordingsOf(event(files), 'm', files);

  it('should name each transcript, and nothing else the event lists', () => {
    const found = of([
      { id: 'a', file_type: 'TRANSCRIPT' },
      { id: 'b', file_type: '', recording_type: 'audio_transcript' },
      { id: 'video', file_type: 'MP4' },
      { id: '', file_type: 'TRANSCRIPT' },
      null,
    ]);
    expect(found.map(({ transcript }) => transcript?.id)).toEqual(['a', 'b']);
  });

  it('should know a transcript again by the key its page was filed under before, whatever is listed beside it', () => {
    const a = { id: 'a', file_type: 'TRANSCRIPT' };
    const before = zoomEventKey(event([a]));
    expect(of([a])[0].recordingKey).toBe(before);
    expect(of([{ id: 'b', file_type: 'TRANSCRIPT' }, a])[1].recordingKey).toBe(before);
    expect(of([{ id: 'b', file_type: 'TRANSCRIPT' }, a])[0].recordingKey).not.toBe(before);
  });

  it.each([[undefined], ['a'], [[]], [[{ id: 'video', file_type: 'MP4' }]]])('should be one unnamed recording when the files are %j', (files) => {
    expect(of(files)).toEqual([{ recordingKey: zoomEventKey(event(files)), transcript: null, alone: true }]);
  });
});

describe('findTranscript', () => {
  const a = listed({ id: 'a', recording_start: FIRST });
  const b = listed({ id: 'b', recording_start: SECOND });

  it('should go by the id first', () => {
    expect(findTranscript([a, b], alone({ id: 'b', recording_start: FIRST }))).toBe(b);
  });

  it('should go by when the recording started if the id is not there, however the time is written', () => {
    expect(findTranscript([a, b], alone({ id: 'x', recording_start: '2026-09-01T10:30:00.000+00:00' }))).toBe(b);
  });

  it('should never take a file that is not a transcript', () => {
    expect(findTranscript([listed({ id: 'a', recording_start: FIRST, file_type: 'MP4' })], alone({ id: 'a', recording_start: FIRST }))).toBeUndefined();
  });

  it.each([
    ['the event names none', a, null],
    ['Zoom says neither its id nor its start', listed({}), { id: 'b', recording_start: SECOND }],
    ['only its start is known, and not the event\'s', listed({ recording_start: FIRST }), { id: 'b' }],
  ])('should take the only transcript when %s', (_when, only, named) => {
    expect(findTranscript([only], alone(named))).toBe(only);
  });

  it('should not take the only transcript, unidentified, for one of several recordings', () => {
    expect(findTranscript([listed({})], { transcript: { id: 'a' }, alone: false })).toBeUndefined();
  });

  it.each([
    ['the only one is another recording by its start', [listed({ recording_start: FIRST })], { id: 'b', recording_start: SECOND }],
    ['the only one is another file by its id', [listed({ id: 'a' })], { id: 'b', recording_start: SECOND }],
    ['the event names none and there are two', [a, b], null],
    ['neither of two has its id or start', [a, b], { id: 'x' }],
    ['two started when it did', [a, listed({ id: 'c', recording_start: FIRST })], { id: 'x', recording_start: FIRST }],
    ['there are none', [], null],
  ])('should find nothing when %s', (_when, files, named) => {
    expect(findTranscript(files, alone(named))).toBeUndefined();
  });
});
