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

const available = (version: string): UpdateEvent => ({ type: 'available', version });
const downloaded = (version: string): UpdateEvent => ({ type: 'downloaded', version });
const failed = (version: string): UpdateEvent => ({ type: 'download-failed', version });

describe('nextUpdateState', () => {
  it('announces a new version and marks it downloading', () => {
    const { state, prompts } = run([available('1.0.27')]);
    expect(prompts).toEqual(['available']);
    expect(state.downloading).toBe('1.0.27');
  });

  it('offers a restart once the download lands, and stops downloading', () => {
    const { state, prompts } = run([available('1.0.27'), downloaded('1.0.27')]);
    expect(prompts).toEqual(['available', 'ready']);
    expect(state.downloading).toBeNull();
    expect(state.ready).toBe('1.0.27');
  });

  it('surfaces a failed download, and stops downloading', () => {
    const { state, prompts } = run([available('1.0.27'), failed('1.0.27')]);
    expect(prompts).toEqual(['available', 'failed']);
    expect(state.downloading).toBeNull();
  });

  it('reports one failure once, though every re-check during it shares the promise', () => {
    // A re-check while downloading gets electron-updater's existing download
    // promise, so its rejection reaches one handler per check.
    const { prompts } = run([
      available('1.0.27'), available('1.0.27'), available('1.0.27'),
      failed('1.0.27'), failed('1.0.27'), failed('1.0.27'),
    ]);
    expect(prompts).toEqual(['available', null, null, 'failed', null, null]);
  });

  it('does not re-announce a version while it is still downloading', () => {
    const { prompts } = run([available('1.0.27'), available('1.0.27')]);
    expect(prompts).toEqual(['available', null]);
  });

  it('stays quiet on re-checks after the version is downloaded', () => {
    // electron-updater re-emits update-available and, after re-validating its
    // cached file, update-downloaded on every re-check.
    const { state, prompts } = run([
      available('1.0.27'), downloaded('1.0.27'),
      available('1.0.27'), downloaded('1.0.27'),
      available('1.0.27'), downloaded('1.0.27'),
    ]);
    expect(prompts).toEqual(['available', 'ready', null, null, null, null]);
    expect(state.ready).toBe('1.0.27');
    expect(state.downloading).toBeNull();
  });

  it('reports a failed re-download of a ready version and withdraws the restart', () => {
    // The cached installer failed validation and fetching it again failed:
    // there is nothing left to install.
    const { state, prompts } = run([
      available('1.0.27'), downloaded('1.0.27'),
      available('1.0.27'), failed('1.0.27'),
    ]);
    expect(prompts).toEqual(['available', 'ready', null, 'failed']);
    expect(state.ready).toBeNull();
  });

  it('offers the restart again once a withdrawn version downloads', () => {
    const { prompts } = run([
      available('1.0.27'), downloaded('1.0.27'),
      available('1.0.27'), failed('1.0.27'),
      available('1.0.27'), downloaded('1.0.27'),
    ]);
    expect(prompts.slice(4)).toEqual([null, 'ready']);
  });

  it('retries a failed download quietly, and offers the restart when it lands', () => {
    const { prompts } = run([
      available('1.0.27'), failed('1.0.27'),
      available('1.0.27'), downloaded('1.0.27'),
    ]);
    expect(prompts).toEqual(['available', 'failed', null, 'ready']);
  });

  it('reports every failed download so the user can fetch it by hand', () => {
    const { prompts } = run([
      available('1.0.27'), failed('1.0.27'),
      available('1.0.27'), failed('1.0.27'),
    ]);
    expect(prompts).toEqual(['available', 'failed', null, 'failed']);
  });

  it('ignores a failure for a version that is not downloading', () => {
    const { state, prompts } = run([failed('1.0.27')]);
    expect(prompts).toEqual([null]);
    expect(state).toEqual(initialUpdateState);
  });

  it('announces a newer version even after an older one is ready', () => {
    const { state, prompts } = run([
      available('1.0.27'), downloaded('1.0.27'),
      available('1.0.28'), downloaded('1.0.28'),
    ]);
    expect(prompts).toEqual(['available', 'ready', 'available', 'ready']);
    expect(state.ready).toBe('1.0.28');
  });

  it('does not mutate the state it is given', () => {
    const before: UpdateState = { ...initialUpdateState };
    nextUpdateState(before, available('1.0.27'));
    expect(before).toEqual(initialUpdateState);
  });
});

describe('manualCheckOutcome', () => {
  const newer = { isUpdateAvailable: true, version: '1.0.27' };
  const ready = run([available('1.0.27'), downloaded('1.0.27')]).state;
  const downloading = run([available('1.0.27')]).state;

  it('says up to date when there is nothing newer', () => {
    expect(manualCheckOutcome(initialUpdateState, initialUpdateState, null)).toEqual({
      kind: 'up-to-date',
    });
    expect(
      manualCheckOutcome(initialUpdateState, initialUpdateState, {
        isUpdateAvailable: false,
        version: '1.0.26',
      }),
    ).toEqual({ kind: 'up-to-date' });
  });

  it('leaves a first sighting to the update-available handler', () => {
    const now = run([available('1.0.27')]).state;
    expect(manualCheckOutcome(initialUpdateState, now, newer)).toEqual({
      kind: 'handled',
      version: '1.0.27',
    });
  });

  it('offers the restart again when the version was already downloaded', () => {
    const now = run([available('1.0.27')], ready).state;
    expect(manualCheckOutcome(ready, now, newer)).toEqual({ kind: 'ready', version: '1.0.27' });
  });

  it('says the download is under way when the version was already announced', () => {
    const now = run([available('1.0.27')], downloading).state;
    expect(manualCheckOutcome(downloading, now, newer)).toEqual({
      kind: 'downloading',
      version: '1.0.27',
    });
  });

  it('stays quiet when the download finished during the check', () => {
    // The update-downloaded handler has just offered the restart.
    const now = run([available('1.0.27'), downloaded('1.0.27')], downloading).state;
    expect(manualCheckOutcome(downloading, now, newer)).toEqual({
      kind: 'handled',
      version: '1.0.27',
    });
  });

  it('stays quiet when the download failed during the check', () => {
    // The failure dialog has just been shown; nothing is downloading now.
    const now = run([available('1.0.27'), failed('1.0.27')], downloading).state;
    expect(manualCheckOutcome(downloading, now, newer)).toEqual({
      kind: 'handled',
      version: '1.0.27',
    });
  });

  it('does not offer a restart for a ready version whose re-download failed', () => {
    const now = run([available('1.0.27'), failed('1.0.27')], ready).state;
    expect(manualCheckOutcome(ready, now, newer)).toEqual({ kind: 'handled', version: '1.0.27' });
  });

  it('treats a newer version than the ready one as a first sighting', () => {
    const now = run([available('1.0.28')], ready).state;
    expect(
      manualCheckOutcome(ready, now, { isUpdateAvailable: true, version: '1.0.28' }),
    ).toEqual({ kind: 'handled', version: '1.0.28' });
  });
});
