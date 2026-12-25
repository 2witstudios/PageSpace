// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TurnErrorNotice } from '@/imago/retained/components/messages/TurnErrorNotice';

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

  it('given a provider-error turn error, should render the provider-error copy', () => {
    render(<TurnErrorNotice data={{ code: 'provider-error' }} />);
    expect(screen.getByTestId('turn-error-notice').textContent).toBe(
      'The assistant could not complete its response. Please try again.',
    );
  });

  it('given an empty-response turn error, should render the empty-response copy', () => {
    render(<TurnErrorNotice data={{ code: 'empty-response' }} />);
    expect(screen.getByTestId('turn-error-notice').textContent).toBe(
      'The model stopped without writing a reply. Please try again.',
    );
  });

  it('given an unknown code or a malformed payload, should render nothing and never echo server text', () => {
    const { container: unknown } = render(<TurnErrorNotice data={{ code: 'something-else', message: '<b>raw</b>' }} />);
    const { container: malformed } = render(<TurnErrorNotice data="context-overflow" />);
    expect([unknown.innerHTML, malformed.innerHTML]).toEqual(['', '']);
  });

  it('says why a turn was cut short (#3317)', () => {
    const { container: capped } = render(<TurnErrorNotice data={{ code: 'step-budget' }} />);
    const { container: halted } = render(<TurnErrorNotice data={{ code: 'tool-calls-no-finish' }} />);
    expect([capped.textContent, halted.textContent]).toEqual(['Stopped at step limit', 'Stopped before finishing']);
  });
});
