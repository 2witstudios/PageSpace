import React, { useRef } from 'react';
import { StickToBottom, useStickToBottomContext } from 'use-stick-to-bottom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import type { UIMessage } from 'ai';
import { VirtualizedMessageList } from '../VirtualizedMessageList';

const messages = Array.from({ length: 60 }, (_, index) => ({
  id: `m${index}`,
  role: 'assistant',
  parts: [{ type: 'text', text: `body ${index}` }],
})) as unknown as UIMessage[];

const renderMessage = (message: UIMessage) => <p data-testid="row">{message.id}</p>;

/** The scroller and the list in one commit, as a chat opened with its messages already loaded. */
function Thread() {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={scrollRef}>
      <VirtualizedMessageList messages={messages} renderMessage={renderMessage} scrollRef={scrollRef} />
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
});
