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
  Reflect.deleteProperty(navigator, 'userAgent');
  useConversationMessagesStore.setState({ byConversationId: {} });
});

describe('savesData()', () => {
  test('the connection', () => {
    assert({
      given: 'data saver, a 2G connection, a fast one, and a browser that says nothing',
      should: 'save data on the first two',
      actual: [{ saveData: true }, { effectiveType: 'slow-2g' }, { saveData: false, effectiveType: '4g' }, undefined].map(savesData),
      expected: [true, true, false, false],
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

  test('a phone that has settled', () => {
    const goIdle = idle();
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

  test('an iPhone', () => {
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) Mobile/15E148' });
    const goIdle = idle();
    const settle = () => {
      vi.advanceTimersByTime(2500);
      goIdle();
      return load.mock.calls.length;
    };
    const chat = (state: 'start' | 'load') => {
      const store = useConversationMessagesStore.getState();
      const generation = store.startLoad('chat-1');
      if (state === 'load') store.applyLoad('chat-1', generation, []);
    };
    mount(h(Probe, { enabled: true }));
    const noChat = settle();
    chat('start');
    const loading = settle();
    chat('load');
    const readable = settle();
    assert({
      given: 'no chat, a chat still loading, and one that has loaded',
      should: 'load only after the last, and say it is iOS',
      actual: [noChat, loading, readable, load.mock.calls],
      expected: [0, 0, 1, [[true]]],
    });
  });

  test('no head start', () => {
    const goIdle = idle();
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
