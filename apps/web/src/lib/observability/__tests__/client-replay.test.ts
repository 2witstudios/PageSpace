import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { isCapacitorApp } = vi.hoisted(() => ({ isCapacitorApp: vi.fn(() => false) }));
vi.mock('@/lib/capacitor-bridge', () => ({ isCapacitorApp }));

import { useConsentStore } from '@/stores/useConsentStore';
import { createReplayGate, followConsent, hideBreadcrumbText, mayRecordReplay, REPLAY_PRIVACY, withReplayGate } from '../client-replay';

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

const fakeReplay = () => {
  let finishStop = () => {};
  return {
    start: vi.fn(),
    startBuffering: vi.fn(),
    stop: vi.fn(() => new Promise<void>((resolve) => { finishStop = resolve; })),
    finishStop: async () => { finishStop(); await settled(); },
  };
};

const setUp = (sample = 0.5) => {
  const choice = { allowed: false };
  const replay = fakeReplay();
  const create = vi.fn(() => replay);
  const gate = createReplayGate({ allowed: () => choice.allowed, create, sample: () => sample });
  const choose = (allowed: boolean) => { choice.allowed = allowed; gate.sync(); };
  /** Whether a recording leaves the browser at this moment. */
  const leaves = () => { const send = vi.fn(async () => ({})); void gate.send(send); return send.mock.calls.length === 1; };
  return { choice, replay, create, gate, choose, leaves };
};

describe('mayRecordReplay', () => {
  beforeEach(() => {
    document.cookie = 'ps_consent=; Max-Age=0; Path=/';
    isCapacitorApp.mockReturnValue(false);
    useConsentStore.getState().hydrate();
  });
  afterEach(() => { delete document.documentElement.dataset.deploymentMode; });

  it('given no choice yet, should be no', () => {
    expect(mayRecordReplay()).toBe(false);
  });

  it('given analytics allowed, then withdrawn, should follow the choice', () => {
    useConsentStore.getState().acceptAll();
    expect(mayRecordReplay()).toBe(true);
    useConsentStore.getState().rejectNonEssential();
    expect(mayRecordReplay()).toBe(false);
  });

  it('given only preferences allowed, should be no', () => {
    useConsentStore.getState().saveCustom({ preferences: true });
    expect(mayRecordReplay()).toBe(false);
  });

  // The native app shows no consent prompt and App Review is told it does not
  // record or analyse usage (5.1.2(i), 2.5.14).
  it('given the native app, should be no whatever is stored', () => {
    useConsentStore.getState().acceptAll();
    isCapacitorApp.mockReturnValue(true);
    expect(mayRecordReplay()).toBe(false);
  });

  it('given an on-premises server, should be no', () => {
    useConsentStore.getState().acceptAll();
    document.documentElement.dataset.deploymentMode = 'onprem';
    expect(mayRecordReplay()).toBe(false);
  });
});

describe('createReplayGate', () => {
  it('given no permission, should not even create replay', () => {
    const { gate, create, leaves } = setUp();
    gate.sync();
    expect(create).not.toHaveBeenCalled();
    expect(leaves()).toBe(false);
  });

  it('given permission, should create it once and let recordings out', () => {
    const { gate, create, choose, leaves } = setUp();
    choose(true);
    gate.sync();
    expect(create).toHaveBeenCalledTimes(1);
    expect(leaves()).toBe(true);
  });

  it('given a withdrawal, should stop at once and send nothing it still holds', () => {
    const { replay, choose, leaves } = setUp();
    choose(true);
    choose(false);
    expect(replay.stop).toHaveBeenCalledTimes(1);
    expect(leaves()).toBe(false);
  });

  it('given a withdrawal this tab was not told about, should refuse the next send and stop once Sentry has finished it', async () => {
    const { replay, choose, choice, leaves } = setUp();
    choose(true);
    choice.allowed = false;
    expect(leaves()).toBe(false);
    // Stopping inside the send would let Sentry start its recorder again after it.
    expect(replay.stop).not.toHaveBeenCalled();
    await settled();
    expect(leaves()).toBe(false);
    expect(replay.stop).toHaveBeenCalledTimes(1);
  });

  it('given permission again before it has stopped, should drop the old recording first, then start', async () => {
    const { replay, choose, leaves } = setUp();
    choose(true);
    choose(false);
    choose(true);
    expect(leaves()).toBe(false);
    expect(replay.startBuffering).not.toHaveBeenCalled();
    await replay.finishStop();
    expect(replay.startBuffering).toHaveBeenCalledTimes(1);
    expect(leaves()).toBe(true);
  });

  it.each([[0.05, 'start'], [0.5, 'startBuffering']] as const)('given permission again and a draw of %s, should %s', async (draw, method) => {
    const { replay, choose } = setUp(draw);
    choose(true);
    choose(false);
    await replay.finishStop();
    choose(true);
    expect(replay.start.mock.calls.length + replay.startBuffering.mock.calls.length).toBe(1);
    expect(replay[method]).toHaveBeenCalledTimes(1);
  });

  it('given a withdrawal while a recording is being sent, should stop only once that send is over, so Sentry cannot restart', async () => {
    const { gate, replay, choose, leaves } = setUp();
    choose(true);
    let arrive = () => {};
    void gate.send(() => new Promise((resolve) => { arrive = () => resolve({}); }));
    choose(false);
    expect(replay.stop).not.toHaveBeenCalled();
    expect(leaves()).toBe(false);
    // Allowed again meanwhile: what was recorded in between is still dropped first.
    choose(true);
    expect(leaves()).toBe(false);
    arrive();
    await settled();
    expect(replay.stop).toHaveBeenCalledTimes(1);
    await replay.finishStop();
    expect(replay.startBuffering).toHaveBeenCalledTimes(1);
    expect(leaves()).toBe(true);
  });
});

describe('withReplayGate', () => {
  const sent = async (type: string, maySend: boolean) => {
    const send = vi.fn(async () => ({ statusCode: 200 }));
    const transport = withReplayGate(() => ({ send, flush: async () => true }), (run) => (maySend ? run(() => true) : Promise.resolve({})))({ url: 'https://sentry.test', recordDroppedEvent: () => {} });
    await transport.send([{}, [[{ type }, type === 'replay_recording' ? '{"segment_id":0}\n[]' : {}]]] as unknown as Parameters<typeof transport.send>[0]);
    return send.mock.calls.length === 1;
  };

  it.each([
    ['replay_event', false, false],
    ['replay_recording', false, false],
    ['replay_recording', true, true],
    ['event', false, true],
    ['transaction', false, true],
  ])('given a %s with permission %s, should send it: %s', async (type, maySend, expected) => {
    expect(await sent(type, maySend)).toBe(expected);
  });

  it('given a recording, should leave the list Sentry adds out, shorten every address and compress it', async () => {
    const send = vi.fn(async (_envelope: unknown) => ({}));
    const transport = withReplayGate(() => ({ send, flush: async () => true }), (run) => run(() => true))({ url: 'https://sentry.test', recordDroppedEvent: () => {} });
    const recording = `{"segment_id":0}\n${JSON.stringify([
      { type: 4, data: { href: 'https://example.com/d/1?note=b#c' } },
      { type: 2, data: { node: { attributes: { href: '/a?note=b', _cssText: 'a{background:url(/x.png)}b{color:#fff}' } } } },
    ])}`;
    const event = { type: 'replay_event', urls: ['/a?note=b'], breadcrumbs: [{ category: 'ui.click', message: 'Delete Secret plan' }] };
    await transport.send([{}, [[{ type: 'replay_event' }, event], [{ type: 'replay_recording', length: 3 }, recording]]] as unknown as Parameters<typeof transport.send>[0]);
    const [, [[, sentEvent], [recordingHeader, sentRecording]]] = send.mock.calls[0][0] as [unknown, [[unknown, unknown], [{ length: number }, Uint8Array]]];
    expect(sentEvent).toEqual({ type: 'replay_event', urls: ['/a'] });
    expect(recordingHeader.length).toBe(sentRecording.length);
    // One line of headers, then zlib, as Sentry's own worker sends it.
    const end = sentRecording.indexOf(10) + 1;
    expect(new TextDecoder().decode(sentRecording.slice(0, end))).toBe('{"segment_id":0}\n');
    expect(JSON.parse(inflateSync(sentRecording.slice(end)).toString())).toEqual([
      { type: 4, data: { href: 'https://example.com/d/1' } },
      { type: 2, data: { node: { attributes: { href: '/a', _cssText: 'a{background:url(/x.png)}b{color:#fff}' } } } },
    ]);
  });
});

describe('followConsent', () => {
  it('should look at the choice at the start, when it changes, and on return to the tab', () => {
    const sync = vi.fn();
    followConsent({ sync, send: async () => ({}) });
    expect(sync).toHaveBeenCalledTimes(1);
    useConsentStore.getState().acceptAll();
    expect(sync).toHaveBeenCalledTimes(2);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(sync).toHaveBeenCalledTimes(3);
  });

  it('given a choice made in another window, should look at once', async () => {
    const sync = vi.fn();
    followConsent({ sync, send: async () => ({}) });
    const other = new BroadcastChannel('ps-consent');
    other.postMessage(null);
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2));
    other.close();
  });
});

describe('what a recording leaves out', () => {
  it('hides text, form fields, media and labels explicitly', () => {
    expect(REPLAY_PRIVACY).toMatchObject({ maskAllText: true, maskAllInputs: true, blockAllMedia: true, beforeAddRecordingEvent: hideBreadcrumbText });
    expect(REPLAY_PRIVACY.maskAttributes).toEqual(expect.arrayContaining(['title', 'aria-label', 'placeholder', 'alt', 'data-value', 'srcdoc']));
  });

  it.each([
    ['mailto:someone@example.com', true], ['MAILTO:someone@example.com', true], ['tel:+123', true], ['data:text/plain,secret', true],
    ['https://example.com/a', false], ['/d/1', false], ['#part', false],
  ])('given a link to %s, should leave the whole link out: %s', (href, left) => {
    const link = document.createElement('a');
    link.setAttribute('href', href);
    expect(REPLAY_PRIVACY.block.some((selector) => link.matches(selector))).toBe(left);
  });

  type Event = Parameters<typeof hideBreadcrumbText>[0];
  const crumb = (payload: Record<string, unknown>) => ({ type: 5, timestamp: 1, data: { tag: 'breadcrumb', payload: { type: 'default', timestamp: 1, ...payload } } }) as unknown as Event;

  it.each(['ui.click', 'ui.keyDown', 'ui.slowClickDetected'])('given %s on a button named after a page, should keep what was used and drop the name', (category) => {
    const kept = hideBreadcrumbText(crumb({
      category, message: 'button[aria-label="Actions for Secret plan"]',
      data: { nodeId: 7, key: 'k', node: { id: 7, tagName: 'button', textContent: '***', attributes: { 'aria-label': 'Actions for Secret plan' } } },
    }));
    expect(JSON.stringify(kept)).not.toMatch(/Secret plan/);
    expect(kept).toMatchObject({ data: { payload: { category, data: { nodeId: 7, node: { id: 7, tagName: 'button' } } } } });
  });

  it.each(['console', 'anything-else'])('given a %s line, should leave it out', (category) => {
    expect(hideBreadcrumbText(crumb({ category, message: 'Secret plan', data: { arguments: ['Secret plan'] } }))).toBeNull();
  });

  it('given a visit to another address or another kind of event, should leave it as it is', () => {
    const visit = crumb({ category: 'navigation', data: { from: '/a', to: '/b' } });
    expect(hideBreadcrumbText(visit)).toBe(visit);
    const span = { type: 5, timestamp: 1, data: { tag: 'performanceSpan', payload: {} } } as unknown as Event;
    expect(hideBreadcrumbText(span)).toBe(span);
  });
});
