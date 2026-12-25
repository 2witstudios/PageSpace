import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { revealMessage, useAnswerRevealMessage, useScrollToMessage, REVEAL_MESSAGE_EVENT } from '../useScrollToMessage';

describe('useScrollToMessage (SLP-2.1 deep link to the message)', () => {
  let scrolled: string[];

  beforeEach(() => {
    scrolled = [];
    HTMLElement.prototype.scrollIntoView = vi.fn(function (this: HTMLElement) {
      scrolled.push(this.getAttribute('data-message-id') ?? '');
    });
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  const row = (id: string) => {
    const element = document.createElement('div');
    element.setAttribute('data-message-id', id);
    return element;
  };

  it('given the message is already rendered, should scroll to it, outline it and report done', () => {
    document.body.append(row('m-1'), row('m-2'));
    const onDone = vi.fn();

    renderHook(() => useScrollToMessage('m-2', onDone));

    expect(scrolled).toEqual(['m-2']);
    expect(document.querySelector('[data-message-id="m-2"]')?.classList.contains('find-highlight-current')).toBe(true);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('given the message renders later (conversation still loading), should scroll to it when it appears', async () => {
    const onDone = vi.fn();
    renderHook(() => useScrollToMessage('m-late', onDone));
    expect(scrolled).toEqual([]);

    document.body.append(row('m-late'));
    await vi.waitFor(() => expect(scrolled).toEqual(['m-late']));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('given the message is not in the DOM (virtualized list), should ask the chat to bring it into view', () => {
    const asked: string[] = [];
    const listener = (event: Event) => asked.push((event as CustomEvent<{ messageId: string }>).detail.messageId);
    window.addEventListener(REVEAL_MESSAGE_EVENT, listener);
    const { unmount } = renderHook(() => useScrollToMessage('m-old'));
    window.removeEventListener(REVEAL_MESSAGE_EVENT, listener);
    unmount();
    expect(asked).toEqual(['m-old']);
  });

  it('given no message id, should do nothing', () => {
    document.body.append(row('m-1'));
    const onDone = vi.fn();
    renderHook(() => useScrollToMessage(null, onDone));
    expect(scrolled).toEqual([]);
    expect(onDone).not.toHaveBeenCalled();
  });

  it('given no component, should still find a message that is drawn later, and ask no longer than that', async () => {
    const asked = vi.fn();
    window.addEventListener(REVEAL_MESSAGE_EVENT, asked);
    revealMessage('m-3');
    document.body.append(row('m-3'));
    await vi.waitFor(() => expect(scrolled).toContain('m-3'));
    const times = asked.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(asked).toHaveBeenCalledTimes(times);
    window.removeEventListener(REVEAL_MESSAGE_EVENT, asked);
  });

  it('a virtualized list scrolls to the message asked for, and a plain one leaves it to the page', () => {
    const scrollTo = vi.fn();
    const { rerender, unmount } = renderHook(({ on }) => useAnswerRevealMessage([{ id: 'a' }, { id: 'b' }], on, scrollTo), { initialProps: { on: false } });
    const ask = (messageId: string) => window.dispatchEvent(new CustomEvent(REVEAL_MESSAGE_EVENT, { detail: { messageId } }));
    ask('b');
    expect(scrollTo).not.toHaveBeenCalled();
    rerender({ on: true });
    ask('b');
    ask('elsewhere');
    expect(scrollTo.mock.calls).toEqual([[1]]);
    unmount();
    ask('b');
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it('given an id with quote characters, should not break the selector', () => {
    document.body.append(row('a"b'));
    renderHook(() => useScrollToMessage('a"b'));
    expect(scrolled).toEqual(['a"b']);
  });
});
