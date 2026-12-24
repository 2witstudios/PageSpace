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

type ReplayOptions = NonNullable<Parameters<typeof Sentry.replayIntegration>[0]>;
type RecordingEvent = Parameters<NonNullable<ReplayOptions['beforeAddRecordingEvent']>>[0];

/** Attributes that can hold what people write: a button named after a page, a search, an embedded page's HTML. */
const MASKED_ATTRIBUTES = [
  'title', 'placeholder', 'aria-label', 'aria-description', 'aria-placeholder', 'aria-roledescription', 'aria-valuetext',
  'alt', 'label', 'value', 'content', 'summary', 'download', 'srcdoc',
  'data-value', 'data-label', 'data-title', 'data-name', 'data-text', 'data-content', 'data-placeholder',
];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/**
 * Sentry's list of what happened (clicks, keys, console lines) copies button labels and console
 * arguments as they are; masking does not reach it. A click keeps its time and the element's kind,
 * a visit to another address and Sentry's own notes stay, and everything else is left out.
 */
export function hideBreadcrumbText(event: RecordingEvent): RecordingEvent | null {
  const { data } = event;
  if (!isRecord(data) || data.tag !== 'breadcrumb') return event;
  const payload = data.payload;
  if (!isRecord(payload) || typeof payload.category !== 'string') return null;
  const { category } = payload;
  if (category === 'navigation' || category.startsWith('replay.')) return event;
  if (!category.startsWith('ui.')) return null;
  const details = isRecord(payload.data) ? payload.data : {};
  const node = isRecord(details.node) ? { id: details.node.id, tagName: details.node.tagName } : undefined;
  const { type, timestamp } = payload;
  return { ...event, data: { ...data, payload: { type, category, timestamp, data: { nodeId: details.nodeId, node } } } } as RecordingEvent;
}

/**
 * A written email address or phone number becomes a link, and Sentry records where a link goes as it
 * is, whatever the masks say. Links to anything but a page are left out whole.
 */
const NOT_A_PAGE_LINK = 'a[href]:not([href^="http:"]):not([href^="https:"]):not([href^="/"]):not([href^="#"])';

/** Sentry's defaults for text, fields and media are written out: a changed default must not start recording what people write. */
export const REPLAY_PRIVACY = {
  maskAllText: true,
  maskAllInputs: true,
  blockAllMedia: true,
  maskAttributes: MASKED_ATTRIBUTES,
  block: [NOT_A_PAGE_LINK],
  beforeAddRecordingEvent: hideBreadcrumbText,
} satisfies ReplayOptions;

const SESSION_SAMPLE_RATE = 0.1;
export const REPLAY_SAMPLE_RATES = { replaysSessionSampleRate: SESSION_SAMPLE_RATE, replaysOnErrorSampleRate: 1.0 } as const;

type MakeTransport = typeof Sentry.makeFetchTransport;
type SendResult = ReturnType<ReturnType<MakeTransport>['send']>;
type Replay = Pick<ReturnType<typeof Sentry.replayIntegration>, 'start' | 'startBuffering' | 'stop'>;

/** Off for everyone until what a recording holds is settled. The consent rule below stays for when it returns. */
const RECORDING_ON: boolean = false;

/** Read from the cookie each time, so a choice made in another tab counts here too. */
export const mayRecordReplay = (): boolean =>
  RECORDING_ON && !isCapacitorApp() && shouldFireAnalytics(getConsentStateFromCookie(), getDeploymentMode());

export type ReplayGate = {
  /** Starts or stops recording to match the choice as it is now. */
  readonly sync: () => void;
  /** Runs `send` if a recording may leave the browser at this moment, and drops the recording if not. */
  readonly send: (send: () => SendResult) => SendResult;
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
  /** Permission was withdrawn and the recording is still to be stopped. */
  let ending = false;
  let stopping = false;
  let sending = 0;

  const start = (): void => {
    if (replay === null) replay = create();
    // Allowed again after a withdrawal: Sentry samples once per install, so choose as it would.
    else if (sample() < SESSION_SAMPLE_RATE) replay.start();
    else replay.startBuffering();
  };

  const sync = (): void => {
    if (on && !allowed()) ending = true;
    if (ending) {
      // Sentry starts its recorder again when a send returns, so it can only be stopped for good after that.
      if (sending > 0) return;
      ending = false;
      on = false;
      stopping = true;
      // Sentry sends what it still holds when it stops; `send` drops that.
      void (replay?.stop() ?? Promise.resolve()).catch(() => undefined).then(() => {
        stopping = false;
        sync();
      });
    } else if (!on && !stopping && allowed()) {
      on = true;
      start();
    }
  };

  const send = (run: () => SendResult): SendResult => {
    if (on && !allowed()) ending = true;
    if (!on || ending) {
      setTimeout(sync, 0);
      return Promise.resolve({});
    }
    sending += 1;
    const sent = () => {
      sending -= 1;
      setTimeout(sync, 0);
    };
    const result = Promise.resolve(run());
    void result.then(sent, sent);
    return result;
  };

  return { sync, send };
}

const REPLAY_ITEMS: ReadonlySet<string> = new Set(['replay_event', 'replay_recording']);

type Envelope = Parameters<ReturnType<MakeTransport>['send']>[0];

/**
 * Sentry's own list of what happened, which `hideBreadcrumbText` does not see, can come along when a
 * recording ends at Sentry's own limits.
 */
const withoutBreadcrumbs = (envelope: Envelope): Envelope => {
  const [headers, items] = envelope as [unknown, [{ type?: string }, unknown][]];
  return [headers, items.map(([header, payload]) => {
    if (header.type !== 'replay_event' || !isRecord(payload)) return [header, payload];
    const { breadcrumbs: _breadcrumbs, ...rest } = payload;
    return [header, rest];
  })] as unknown as Envelope;
};

/** Sentry's own transport, except that a recording goes through the gate. */
export const withReplayGate = (makeTransport: MakeTransport, throughGate: ReplayGate['send']): MakeTransport =>
  (options) => {
    const transport = makeTransport(options);
    return {
      ...transport,
      send: (envelope) =>
        envelope[1].some(([header]) => REPLAY_ITEMS.has(header.type ?? ''))
          ? throughGate(() => transport.send(withoutBreadcrumbs(envelope)))
          : transport.send(envelope),
    };
  };

/** Keeps recording in step with the choice: when it changes here or in another window, and on return to this one. */
export function followConsent(gate: ReplayGate): void {
  gate.sync();
  const windows = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('ps-consent');
  windows?.addEventListener('message', gate.sync);
  window.addEventListener(CONSENT_CHANGED_EVENT, () => {
    gate.sync();
    windows?.postMessage(null);
  });
  document.addEventListener('visibilitychange', gate.sync);
}
