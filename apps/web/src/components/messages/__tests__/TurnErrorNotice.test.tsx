import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TurnErrorNotice } from '../TurnErrorNotice';

describe('TurnErrorNotice', () => {
  it('CHAT-7 given a context overflow with a compaction under way, should say to try again after it compacts', () => {
    render(<TurnErrorNotice data={{ code: 'context-overflow', compacting: true }} />);
    expect(screen.getByTestId('turn-error-notice').textContent).toBe(
      'This conversation is too long for the model — start a new conversation, or try again after it compacts.',
    );
  });

  it('CHAT-7 given a context overflow with nothing to compact, should not promise a compaction', () => {
    render(<TurnErrorNotice data={{ code: 'context-overflow', compacting: false }} />);
    expect(screen.getByTestId('turn-error-notice').textContent).toBe(
      'This conversation is too long for the model — start a new conversation, or try again with a shorter request.',
    );
  });

  it('given an unknown code or a malformed payload, should render nothing and never echo server text', () => {
    const { container: unknown } = render(<TurnErrorNotice data={{ code: 'something-else', message: '<b>raw</b>' }} />);
    const { container: malformed } = render(<TurnErrorNotice data="context-overflow" />);
    expect([unknown.innerHTML, malformed.innerHTML]).toEqual(['', '']);
  });
});
