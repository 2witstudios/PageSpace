import { afterEach, describe, expect, it, vi } from 'vitest';

const { mockLock } = vi.hoisted(() => ({ mockLock: vi.fn() }));
vi.mock('@pagespace/db/advisory-lock', () => ({ withBlockingAdvisoryLock: mockLock }));

import { inRecordingTurn, runOncePerEvent, zoomEventKey } from '../event-once';

afterEach(() => { vi.useRealTimers(); mockLock.mockReset(); });

const RECORDED = 'recording.transcript_completed';
const key = (object: Record<string, unknown>, event = RECORDED, event_ts: unknown = 1) => zoomEventKey({ event, event_ts, payload: { object } });
const files = (...ids: unknown[]) => ids.map((id) => ({ id, download_url: `https://zoom.us/${Math.random()}` }));

describe('zoomEventKey', () => {
  it('should know a recording by its files, whatever else a delivery changes', () => {
    const first = key({ uuid: 'm', topic: 'Standup', recording_files: files('a', 'b') });
    expect(key({ uuid: 'm', topic: 'Renamed', recording_files: files('b', 'a') }, RECORDED, 2)).toBe(first);
  });

  it.each([
    ['another recording of the meeting', key({ uuid: 'm', recording_files: files('b') })],
    ['the same file ids in another meeting', key({ uuid: 'n', recording_files: files('a') })],
    ['another event about it', key({ uuid: 'm', recording_files: files('a') }, 'recording.completed')],
  ])('should tell apart %s', (_what, other) => {
    expect(key({ uuid: 'm', recording_files: files('a') })).not.toBe(other);
  });

  it.each([
    ['no files', {}],
    ['files without ids', { recording_files: files('', undefined) }],
    ['a file list that is not one', { recording_files: 'a' }],
  ])('given %s, should tell events of a meeting apart by when they happened', (_what, rest) => {
    expect(key({ uuid: 'm', ...rest }, RECORDED, 1)).toBe(key({ uuid: 'm', ...rest }, RECORDED, 1));
    expect(key({ uuid: 'm', ...rest }, RECORDED, 1)).not.toBe(key({ uuid: 'm', ...rest }, RECORDED, 2));
  });

  it('given no meeting id, should only match the same payload', () => {
    expect(key({ topic: 'a' })).toBe(key({ topic: 'a' }));
    expect(key({ topic: 'a' })).not.toBe(key({ topic: 'b' }));
    expect(() => zoomEventKey({ event: RECORDED, payload: null })).not.toThrow();
  });
});

describe('when the lock cannot be had', () => {
  const NO_CONNECTION = { outcome: 'connection_error', error: new Error('timeout exceeded when trying to connect') };

  it('should wait for a connection to file a recording, as Zoom will not send it again', async () => {
    vi.useFakeTimers();
    mockLock.mockResolvedValueOnce(NO_CONNECTION).mockResolvedValueOnce({ outcome: 'acquired', result: undefined, lockLost: false });
    const turn = inRecordingTurn('user-1', 'recording-1', async () => {});
    await vi.runAllTimersAsync();
    expect(await turn).toMatchObject({ outcome: 'acquired' });
    expect(mockLock).toHaveBeenCalledTimes(2);
  });

  it('should give up on a recording in the end', async () => {
    vi.useFakeTimers();
    mockLock.mockResolvedValue(NO_CONNECTION);
    const turn = inRecordingTurn('user-1', 'recording-1', async () => {});
    await vi.runAllTimersAsync();
    expect(await turn).toBe(NO_CONNECTION);
  });

  it.each([[NO_CONNECTION], [{ outcome: 'lock_busy' }]])('should start no workflow (%j)', async (outcome) => {
    mockLock.mockResolvedValue(outcome);
    const start = vi.fn();
    await expect(runOncePerEvent('t1', { event: RECORDED, payload: {} }, start)).rejects.toThrow(/Could not check/);
    expect(start).not.toHaveBeenCalled();
  });
});
