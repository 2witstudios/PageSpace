import React, { useRef } from 'react';
import { StickToBottom, useStickToBottomContext } from 'use-stick-to-bottom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import type { UIMessage } from 'ai';
import { VirtualizedMessageList } from '../VirtualizedMessageList';

const messagesFrom = (first: number, count: number) => Array.from({ length: count }, (_, index) => ({
  id: `m${first + index}`,
  role: 'assistant',
  parts: [{ type: 'text', text: `body ${first + index}` }],
})) as unknown as UIMessage[];
const messages = messagesFrom(50, 60);

const renderMessage = (message: UIMessage) => <p data-testid="row">{message.id}</p>;

/** The scroller and the list in one commit, as a chat opened with its messages already loaded. */
function Thread({ shown = messages }: { shown?: UIMessage[] }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={scrollRef} data-testid="scroller">
      <VirtualizedMessageList messages={shown} renderMessage={renderMessage} scrollRef={scrollRef} />
    </div>
  );
}

/** The same through the chat's real scroller, whose ref holds undefined, not null, until attached. */
function StickyRows() {
  const { scrollRef } = useStickToBottomContext();
  return (
    <StickToBottom.Content>
      <VirtualizedMessageList messages={messages} renderMessage={renderMessage} scrollRef={scrollRef} />
    </StickToBottom.Content>
  );
}

describe('VirtualizedMessageList on mount', () => {
  beforeEach(() => {
    // jsdom lays nothing out: give every element a height, so the virtualizer sees a viewport.
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(390);
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.scrollTo ??= () => {};
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('given a scroller mounted in the same commit, should draw rows without another render from its parent', () => {
    const view = render(<Thread />);
    expect(view.getAllByTestId('row').length).toBeGreaterThan(0);
  });

  it("given the chat's own scroller mounted in the same commit, should draw rows too", () => {
    const view = render(<StickToBottom><StickyRows /></StickToBottom>);
    expect(view.getAllByTestId('row').length).toBeGreaterThan(0);
  });

  it('given older messages loaded first after that mount, should keep the reader where they were', () => {
    // The scroller is as tall as the list inside it says it is.
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return Number.parseFloat((this.firstElementChild as HTMLElement | null)?.style.height ?? '0') || 0;
    });
    const view = render(<Thread />);
    const scroller = view.getByTestId('scroller');
    const before = scroller.scrollHeight;
    scroller.scrollTop = 50;
    view.rerender(<Thread shown={[...messagesFrom(0, 50), ...messages]} />);

    const added = scroller.scrollHeight - before;
    expect(added).toBeGreaterThan(0);
    expect(scroller.scrollTop).toBe(50 + added);
  });
});
