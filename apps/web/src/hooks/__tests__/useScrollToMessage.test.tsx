import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useScrollToMessage, REVEAL_MESSAGE_EVENT } from '../useScrollToMessage';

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

  it('given an id with quote characters, should not break the selector', () => {
    document.body.append(row('a"b'));
    renderHook(() => useScrollToMessage('a"b'));
    expect(scrolled).toEqual(['a"b']);
  });
});
