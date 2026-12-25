// @vitest-environment jsdom
import { createElement as h } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '../../test-support/dom';
import { useConversationMessagesStore } from '@/imago/retained/stores/useConversationMessagesStore';
import { savesData, useWarmDocumentEditor, whenIdle } from './use-warm-document-editor';

const load = vi.fn();
function Probe({ enabled }: { enabled: boolean }) {
  useWarmDocumentEditor(enabled, load);
  return null;
}

const connect = (connection: unknown) => Object.defineProperty(navigator, 'connection', { configurable: true, value: connection });

beforeEach(() => {
  vi.useFakeTimers();
  load.mockReset();
});

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, 'connection');
  useConversationMessagesStore.setState({ byConversationId: {} });
});

describe('savesData()', () => {
  test('the connection', () => {
    assert({
      given: 'data saver, 2G and 3G connections, a fast one, and a browser that says nothing',
      should: 'save data on all but the last two',
      actual: [{ saveData: true }, { effectiveType: 'slow-2g' }, { effectiveType: '2g' }, { effectiveType: '3g' }, { saveData: false, effectiveType: '4g' }, undefined].map(savesData),
      expected: [true, true, true, true, false, false],
    });
  });
});

describe('whenIdle()', () => {
  test('a browser with no idle callback', () => {
    vi.stubGlobal('requestIdleCallback', undefined);
    const run = vi.fn();
    // A timer 400ms late: something else held the thread.
    const now = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(650).mockReturnValueOnce(700).mockReturnValueOnce(955);
    whenIdle(run);
    vi.advanceTimersByTime(250);
    const busy = run.mock.calls.length;
    vi.advanceTimersByTime(250);
    now.mockRestore();
    assert({ given: 'a late timer, then one on time', should: 'wait for the one on time', actual: [busy, run.mock.calls.length], expected: [0, 1] });
  });
});

describe('useWarmDocumentEditor()', () => {
  const idle = () => {
    const waiting: (() => void)[] = [];
    vi.stubGlobal('requestIdleCallback', (run: () => void) => waiting.push(run));
    vi.stubGlobal('cancelIdleCallback', (id: number) => { waiting[id - 1] = () => {}; });
    return () => waiting.forEach((run) => run());
  };

  const chatLoaded = () => {
    const store = useConversationMessagesStore.getState();
    store.applyLoad('chat-0', store.startLoad('chat-0'), []);
  };

  test('a phone that has settled', () => {
    const goIdle = idle();
    chatLoaded();
    mount(h(Probe, { enabled: true }));
    goIdle();
    const early = load.mock.calls.length;
    vi.advanceTimersByTime(2500);
    const settled = load.mock.calls.length;
    goIdle();
    assert({
      given: 'a first screen that settles, and then a browser that goes idle',
      should: 'load only once both have happened',
      actual: [early, settled, load.mock.calls.length],
      expected: [0, 0, 1],
    });
  });

  test('a chat that is still loading', () => {
    const goIdle = idle();
    const generation = useConversationMessagesStore.getState().startLoad('chat-1');
    mount(h(Probe, { enabled: true }));
    vi.advanceTimersByTime(2500);
    goIdle();
    const loading = load.mock.calls.length;
    useConversationMessagesStore.getState().applyLoad('chat-1', generation, []);
    const loaded = load.mock.calls.length;
    goIdle();
    assert({
      given: 'a settled, idle phone whose chat is still loading, and then has loaded',
      should: 'let the chat go first, then load when idle again',
      actual: [loading, loaded, load.mock.calls.length],
      expected: [0, 0, 1],
    });
  });

  test('a chat whose conversation is not known yet', () => {
    const goIdle = idle();
    mount(h(Probe, { enabled: true }));
    vi.advanceTimersByTime(6000);
    goIdle();
    const unknown = load.mock.calls.length;
    const generation = useConversationMessagesStore.getState().startLoad('chat-1');
    vi.advanceTimersByTime(10_000);
    goIdle();
    const loading = load.mock.calls.length;
    useConversationMessagesStore.getState().applyLoad('chat-1', generation, []);
    goIdle();
    assert({
      given: 'a conversation list that arrives late, then a chat that is slow to load',
      should: 'let both go first',
      actual: [unknown, loading, load.mock.calls.length],
      expected: [0, 0, 1],
    });
  });

  test('no chat to load', () => {
    const goIdle = idle();
    mount(h(Probe, { enabled: true }));
    vi.advanceTimersByTime(12_499);
    goIdle();
    const waiting = load.mock.calls.length;
    vi.advanceTimersByTime(1);
    goIdle();
    assert({ given: 'a new chat, with nothing to load', should: 'stop waiting for one after a while', actual: [waiting, load.mock.calls.length], expected: [0, 1] });
  });

  test('a screen closed while its chat loads', () => {
    const goIdle = idle();
    const generation = useConversationMessagesStore.getState().startLoad('chat-1');
    mount(h(Probe, { enabled: true }));
    vi.advanceTimersByTime(2500);
    unmountAll();
    useConversationMessagesStore.getState().applyLoad('chat-1', generation, []);
    goIdle();
    assert({ given: 'a chat that loads after its screen is gone', should: 'load nothing', actual: load.mock.calls.length, expected: 0 });
  });

  test('no head start', () => {
    const goIdle = idle();
    chatLoaded();
    mount(h(Probe, { enabled: false }));
    connect({ saveData: true });
    mount(h(Probe, { enabled: true }));
    connect({ saveData: false });
    mount(h(Probe, { enabled: true }));
    vi.advanceTimersByTime(2500);
    unmountAll();
    goIdle();
    assert({ given: 'a window that is no phone, data saver, and a screen closed first', should: 'load nothing', actual: load.mock.calls.length, expected: 0 });
  });
});
