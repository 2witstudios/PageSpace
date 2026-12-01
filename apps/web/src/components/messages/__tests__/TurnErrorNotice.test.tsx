import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TurnErrorNotice } from '../TurnErrorNotice';
import { TURN_ERROR_MESSAGES } from '@/lib/ai/shared/turn-error';

describe('TurnErrorNotice', () => {
  it('CHAT-7 given a context-overflow outcome, should tell the person what to do in our own words', () => {
    render(<TurnErrorNotice data={{ code: 'context-overflow' }} />);
    expect(screen.getByTestId('turn-error-notice').textContent).toBe(TURN_ERROR_MESSAGES['context-overflow']);
  });

  it('given an unknown code or a malformed payload, should render nothing and never echo server text', () => {
    const { container: unknown } = render(<TurnErrorNotice data={{ code: 'something-else', message: '<b>raw</b>' }} />);
    const { container: malformed } = render(<TurnErrorNotice data="context-overflow" />);
    expect([unknown.innerHTML, malformed.innerHTML]).toEqual(['', '']);
  });
});
