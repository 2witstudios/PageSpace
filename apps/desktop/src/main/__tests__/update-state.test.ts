import { describe, it, expect } from 'vitest';
import {
  initialUpdateState,
  manualCheckOutcome,
  nextUpdateState,
  type UpdateEvent,
  type UpdatePrompt,
  type UpdateState,
} from '../update-state';

/** Feed events through the reducer, collecting every prompt it asks for. */
function run(events: UpdateEvent[], from: UpdateState = initialUpdateState) {
  let state = from;
  const prompts: UpdatePrompt[] = [];
  for (const event of events) {
    const transition = nextUpdateState(state, event);
    state = transition.state;
    prompts.push(transition.prompt);
  }
  return { state, prompts };
}

const check: UpdateEvent = { type: 'checking' };
const available = (version: string): UpdateEvent => ({ type: 'available', version });
const downloaded = (version: string): UpdateEvent => ({ type: 'downloaded', version });
const error: UpdateEvent = { type: 'error' };

describe('nextUpdateState', () => {
  it('announces a new version and marks it downloading', () => {
    const { state, prompts } = run([check, available('1.0.27')]);
    expect(prompts).toEqual([null, 'available']);
    expect(state.downloading).toBe('1.0.27');
    expect(state.checking).toBe(false);
  });

  it('offers a restart once the download lands, and stops downloading', () => {
    const { state, prompts } = run([check, available('1.0.27'), downloaded('1.0.27')]);
    expect(prompts).toEqual([null, 'available', 'ready']);
    expect(state.downloading).toBeNull();
    expect(state.ready).toBe('1.0.27');
  });

  it('surfaces an error that arrives while downloading, and stops downloading', () => {
    const { state, prompts } = run([check, available('1.0.27'), error]);
    expect(prompts).toEqual([null, 'available', 'failed']);
    expect(state.downloading).toBeNull();
  });

  it('keeps a failed background check console-only', () => {
    // Offline, DNS, GitHub down: nothing the user can act on.
    const { state, prompts } = run([check, error]);
    expect(prompts).toEqual([null, null]);
    expect(state.downloading).toBeNull();
    expect(state.checking).toBe(false);
  });

  it('attributes an error during a re-check to the check, not the download in flight', () => {
    const { state, prompts } = run([check, available('1.0.27'), check, error]);
    expect(prompts).toEqual([null, 'available', null, null]);
    expect(state.downloading).toBe('1.0.27');
  });

  it('does not re-announce a version while it is still downloading', () => {
    const { prompts } = run([check, available('1.0.27'), check, available('1.0.27')]);
    expect(prompts).toEqual([null, 'available', null, null]);
  });

  it('stays quiet on re-checks after the version is downloaded', () => {
    // electron-updater re-emits update-available and, after re-validating its
    // cached file, update-downloaded on every re-check.
    const { state, prompts } = run([
      check, available('1.0.27'), downloaded('1.0.27'),
      check, available('1.0.27'), downloaded('1.0.27'),
      check, available('1.0.27'), downloaded('1.0.27'),
    ]);
    expect(prompts).toEqual([
      null, 'available', 'ready',
      null, null, null,
      null, null, null,
    ]);
    expect(state.ready).toBe('1.0.27');
    expect(state.downloading).toBeNull();
  });

  it('does not report a failed re-validation of a version that is already ready', () => {
    const { prompts } = run([
      check, available('1.0.27'), downloaded('1.0.27'),
      check, available('1.0.27'), error,
    ]);
    expect(prompts.slice(3)).toEqual([null, null, null]);
  });

  it('retries a failed download quietly, and offers the restart when it lands', () => {
    const { prompts } = run([
      check, available('1.0.27'), error,
      check, available('1.0.27'), downloaded('1.0.27'),
    ]);
    expect(prompts).toEqual([null, 'available', 'failed', null, null, 'ready']);
  });

  it('reports every failed download so the user can fetch it by hand', () => {
    const { prompts } = run([
      check, available('1.0.27'), error,
      check, available('1.0.27'), error,
    ]);
    expect(prompts).toEqual([null, 'available', 'failed', null, null, 'failed']);
  });

  it('announces a newer version even after an older one is ready', () => {
    const { state, prompts } = run([
      check, available('1.0.27'), downloaded('1.0.27'),
      check, available('1.0.28'), downloaded('1.0.28'),
    ]);
    expect(prompts).toEqual([null, 'available', 'ready', null, 'available', 'ready']);
    expect(state.ready).toBe('1.0.28');
  });

  it('clears the check flag when no update is available', () => {
    const { state, prompts } = run([check, { type: 'not-available' }]);
    expect(prompts).toEqual([null, null]);
    expect(state.checking).toBe(false);
  });

  it('does not mutate the state it is given', () => {
    const before: UpdateState = { ...initialUpdateState };
    nextUpdateState(before, available('1.0.27'));
    expect(before).toEqual(initialUpdateState);
  });
});

describe('manualCheckOutcome', () => {
  const ready = run([check, available('1.0.27'), downloaded('1.0.27')]).state;
  const downloading = run([check, available('1.0.27')]).state;

  it('says up to date when there is nothing newer', () => {
    expect(manualCheckOutcome(initialUpdateState, null)).toEqual({ kind: 'up-to-date' });
    expect(
      manualCheckOutcome(initialUpdateState, { isUpdateAvailable: false, version: '1.0.26' }),
    ).toEqual({ kind: 'up-to-date' });
  });

  it('leaves a first sighting to the update-available handler', () => {
    expect(
      manualCheckOutcome(initialUpdateState, { isUpdateAvailable: true, version: '1.0.27' }),
    ).toEqual({ kind: 'announced', version: '1.0.27' });
  });

  it('offers the restart again when the version is already downloaded', () => {
    expect(manualCheckOutcome(ready, { isUpdateAvailable: true, version: '1.0.27' })).toEqual({ kind: 'ready', version: '1.0.27' });
  });

  it('says the download is under way when the version was already announced', () => {
    expect(
      manualCheckOutcome(downloading, { isUpdateAvailable: true, version: '1.0.27' }),
    ).toEqual({ kind: 'downloading', version: '1.0.27' });
  });

  it('treats a newer version than the ready one as a first sighting', () => {
    expect(manualCheckOutcome(ready, { isUpdateAvailable: true, version: '1.0.28' })).toEqual({ kind: 'announced', version: '1.0.28' });
  });
});
