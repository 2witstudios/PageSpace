/**
 * Sentry Session Replay in the browser: only while the person allows analytics.
 *
 * Never in the native apps: they show no consent prompt, and App Review is told
 * the app does not record or analyse usage (Guidelines 5.1.2(i), 2.5.14).
 */
import { shouldFireAnalytics } from '@pagespace/lib/consent';
import type * as Sentry from '@sentry/nextjs';
import { isCapacitorApp } from '@/lib/capacitor-bridge';
import { getDeploymentMode } from '@/lib/deployment-mode';
import { CONSENT_CHANGED_EVENT, getConsentStateFromCookie } from '@/stores/useConsentStore';

/** Sentry's defaults, written out: a changed default must not start recording what people write. */
export const REPLAY_PRIVACY = { maskAllText: true, maskAllInputs: true, blockAllMedia: true } as const;

const SESSION_SAMPLE_RATE = 0.1;
export const REPLAY_SAMPLE_RATES = { replaysSessionSampleRate: SESSION_SAMPLE_RATE, replaysOnErrorSampleRate: 1.0 } as const;

type MakeTransport = typeof Sentry.makeFetchTransport;
type Replay = Pick<ReturnType<typeof Sentry.replayIntegration>, 'start' | 'startBuffering' | 'stop'>;

/** Read from the cookie each time, so a choice made in another tab counts here too. */
export const mayRecordReplay = (): boolean =>
  !isCapacitorApp() && shouldFireAnalytics(getConsentStateFromCookie(), getDeploymentMode());

export type ReplayGate = {
  /** Starts or stops recording to match the choice as it is now. */
  readonly sync: () => void;
  /** Whether a recording may leave the browser at this moment. */
  readonly maySend: () => boolean;
};

/**
 * Replay does not exist until it is allowed: with errors sampled it would otherwise keep the last
 * minute of every visit from the first page on. `create` installs it, and it samples itself.
 */
export function createReplayGate<T extends Replay>({ allowed, create, sample = Math.random }: {
  readonly allowed: () => boolean;
  readonly create: () => T;
  readonly sample?: () => number;
}): ReplayGate {
  let replay: T | null = null;
  let on = false;
  let stopping: Promise<void> | null = null;

  const start = (): void => {
    if (replay === null) replay = create();
    // Allowed again after a withdrawal: Sentry samples once per install, so choose as it would.
    else if (sample() < SESSION_SAMPLE_RATE) replay.start();
    else replay.startBuffering();
  };

  const sync = (): void => {
    const now = allowed();
    if (now === on) return;
    on = now;
    if (!now) {
      // Sentry sends what it still holds when it stops; `maySend` drops that until it is done.
      const stopped = (replay?.stop() ?? Promise.resolve()).catch(() => undefined).then(() => {
        stopping = null;
        if (on) start();
      });
      stopping = stopped;
    } else if (stopping === null) start();
  };

  return { sync, maySend: () => { sync(); return on && stopping === null; } };
}

const REPLAY_ITEMS: ReadonlySet<string> = new Set(['replay_event', 'replay_recording']);

/** Sentry's own transport, except that a recording is dropped unless it may be sent. */
export const withReplayGate = (makeTransport: MakeTransport, maySend: () => boolean): MakeTransport =>
  (options) => {
    const transport = makeTransport(options);
    return {
      ...transport,
      send: (envelope) =>
        envelope[1].some(([header]) => REPLAY_ITEMS.has(header.type ?? '')) && !maySend()
          ? Promise.resolve({})
          : transport.send(envelope),
    };
  };

/** Keeps recording in step with the choice: when it changes here, and on return from another tab. */
export function followConsent(gate: ReplayGate): void {
  gate.sync();
  window.addEventListener(CONSENT_CHANGED_EVENT, gate.sync);
  document.addEventListener('visibilitychange', gate.sync);
}
