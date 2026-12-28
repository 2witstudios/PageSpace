// @vitest-environment jsdom
import '@/test/imago-setup';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { LoadOlderMessages } from './LoadOlderMessages';

const ROW = 100;

/** A list whose scroller is `ROW` px a message, and loads as many older ones as `answer` says. */
function List({ answer }: { answer: () => Promise<{ older: number; more: boolean }> }) {
  const [{ count, hasMore }, set] = useState({ count: 10, hasMore: true });
  const [loading, setLoading] = useState(false);
  return (
    <div
      data-testid="scroller"
      style={{ overflowY: 'auto' }}
      ref={(box) => { if (box) Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => box.querySelectorAll('p').length * ROW }); }}
    >
      <div>
        <LoadOlderMessages
          hasMore={hasMore}
          loading={loading}
          onLoad={async (beforeShown) => {
            setLoading(true);
            try {
              const { older, more } = await answer();
              beforeShown();
              set((held) => ({ count: held.count + older, hasMore: more }));
            } catch { /* shown by nothing here */ }
            setLoading(false);
          }}
        />
        {Array.from({ length: count }, (_, i) => <p key={i} />)}
      </div>
    </div>
  );
}

const press = () => act(async () => { fireEvent.click(screen.getByText('Load older messages')); });

describe('LoadOlderMessages', () => {
  it.each([true, false])('keeps what the reader sees in its place (more after it: %s)', async (more) => {
    render(<List answer={async () => ({ older: 5, more })} />);
    const scroller = screen.getByTestId('scroller');
    scroller.scrollTop = 30;
    await press();
    expect(scroller.scrollTop).toBe(530);
    expect(screen.queryByText('Load older messages') !== null).toBe(more);
  });

  it('goes by where the reader is when they arrive, not when they were asked for', async () => {
    let answer: (page: { older: number; more: boolean }) => void = () => {};
    render(<List answer={() => new Promise((resolve) => { answer = resolve; })} />);
    const scroller = screen.getByTestId('scroller');
    scroller.scrollTop = 0;
    await press();
    expect(screen.getByRole('button')).toBeDisabled();
    scroller.scrollTop = 200;
    await act(async () => answer({ older: 5, more: false }));
    expect(scroller.scrollTop).toBe(700);
  });

  it('moves nothing when they could not be loaded', async () => {
    render(<List answer={vi.fn().mockRejectedValue(new Error('offline'))} />);
    const scroller = screen.getByTestId('scroller');
    scroller.scrollTop = 30;
    await press();
    expect(scroller.scrollTop).toBe(30);
    expect(screen.getByRole('button')).toBeEnabled();
  });
});
