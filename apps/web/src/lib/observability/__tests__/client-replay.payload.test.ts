import { createRequire } from 'node:module';
import { inflateSync } from 'node:zlib';
import type * as SentryClient from '@sentry/nextjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getSentryOptions } from '@pagespace/lib/observability/sentry-env';
import { createReplayGate, REPLAY_PRIVACY, withReplayGate } from '../client-replay';

// Under Node, '@sentry/nextjs' is its server build. Its browser build is made of '@sentry/react'.
const require = createRequire(import.meta.url);
const Sentry: typeof SentryClient = createRequire(require.resolve('@sentry/nextjs'))('@sentry/react');

/** The real SDK with our settings: what these tests read is what would leave the browser. */
const sent: { type: string; text: string }[] = [];

const readable = (type: string, payload: unknown): string => {
  if (!(payload instanceof Uint8Array)) return typeof payload === 'string' ? payload : JSON.stringify(payload);
  return type === 'replay_recording' ? inflateSync(payload.slice(payload.indexOf(10) + 1)).toString() : new TextDecoder().decode(payload);
};
const of = (type: string) => sent.filter((item) => item.type === type).map((item) => item.text).join('\n');

let replay: ReturnType<typeof Sentry.replayIntegration>;

beforeAll(async () => {
  // The SDK records only where it sees a browser; under Node this is the mark it looks for.
  Object.defineProperty(process, 'type', { value: 'renderer', configurable: true });
  document.title = 'PrivateTitle';
  document.body.innerHTML = `
    <p>PrivateText</p>
    <input value="PrivateField" placeholder="PrivatePlaceholder">
    <button id="menu" aria-label="Actions for PrivateLabel" title="PrivateTooltip" aria-expanded="false" data-unheard-of="PrivateData">x</button>
    <a id="page" href="/d/kept?note=PrivateQuery#PrivateHash">x</a>
    <a href="https://other.example.com/PrivateSite">x</a>
    <a href="mailto:PrivateMail@example.com">x</a>
    <div style="color:red">x</div>`;
  const gate = createReplayGate({ allowed: () => true, create: () => replay });
  replay = Sentry.replayIntegration({ ...REPLAY_PRIVACY, minReplayDuration: 0 });
  Sentry.init({
    ...getSentryOptions({ nodeEnv: 'test', dsn: 'https://key@reports.example.com/1' }, [Sentry.breadcrumbsIntegration({ console: false })]),
    replaysSessionSampleRate: 1,
    transport: withReplayGate(() => ({
      send: async (envelope) => {
        for (const [header, payload] of envelope[1]) sent.push({ type: header.type ?? '', text: readable(header.type ?? '', payload) });
        return {};
      },
      flush: async () => true,
    }), gate.send),
  });
  Sentry.addIntegration(replay);
  gate.sync();
  document.getElementById('menu')!.click();
  document.querySelector('input')!.dispatchEvent(new KeyboardEvent('keypress', { key: 'P', bubbles: true }));
  console.info('PrivateConsole');
  document.getElementById('menu')!.setAttribute('aria-label', 'Actions for PrivateChange');
  const added = document.createElement('button');
  added.setAttribute('aria-label', 'PrivateAdded');
  document.body.append(added);
  history.pushState(null, '', '/d/kept?note=PrivateStep#PrivateStepHash');
  document.title = 'PrivateNextTitle';
  await new Promise((resolve) => setTimeout(resolve, 50));
  Sentry.captureException(new Error('boom'));
  await replay.flush();
  await vi.waitFor(() => expect(of('replay_recording')).not.toBe(''));
});
afterAll(async () => {
  await Sentry.close();
  Reflect.deleteProperty(process, 'type');
});

describe('what leaves the browser', () => {
  it('should be a recording that still shows the page, the click and the visit', () => {
    const recording = of('replay_recording');
    expect(recording).toContain('"tagName":"button"');
    expect(recording).toContain('"aria-expanded":"false"');
    expect(recording).toContain('/d/kept');
    expect(recording).toContain('https://other.example.com"');
    expect(recording).toContain('"ui.click"');
    expect(recording).toContain('color:red');
  });

  it.each(['replay_recording', 'replay_event', 'event'])('should hold nothing people wrote, in a %s', (type) => {
    expect(of(type)).not.toBe('');
    expect(of(type).match(/Private\w+/g) ?? []).toEqual([]);
  });

  it('should keep in an error report only which kind of element was used, and no console lines', () => {
    const { breadcrumbs } = JSON.parse(of('event')) as { breadcrumbs: { category: string; message?: string }[] };
    const used = breadcrumbs.filter(({ category }) => category.startsWith('ui.'));
    expect(used.map(({ category, message }) => [category, message])).toEqual([['ui.click', 'button'], ['ui.input', 'input']]);
    expect(breadcrumbs.map(({ category }) => category)).toContain('navigation');
    expect(breadcrumbs.map(({ category }) => category)).not.toContain('console');
  });

  it('should hold no picture address from a style, whether it was there or changed later', async () => {
    const send = vi.fn(async (_envelope: unknown) => ({}));
    const transport = withReplayGate(() => ({ send, flush: async () => true }), (run) => run(() => true))({} as never);
    const events = [
      { type: 2, data: { node: { attributes: { style: 'color:red;background:url("https://example.com/Private (1).png")' } } } },
      { type: 3, data: { source: 0, attributes: [{ id: 1, attributes: { style: { color: 'blue', 'background-image': ['url(https://example.com/PrivateChange.png)', 'important'] } } }] } },
    ];
    await transport.send([{}, [[{ type: 'replay_recording', length: 0 }, `{"segment_id":0}\n${JSON.stringify(events)}`]]] as never);
    const [, [[, payload]]] = send.mock.calls[0][0] as [unknown, [[unknown, unknown]]];
    const recording = readable('replay_recording', payload);
    expect(recording).not.toContain('Private');
    expect(recording).toContain('color:red;background:none');
    expect(recording).toContain('"background-image":["none","important"]');
  });
});
