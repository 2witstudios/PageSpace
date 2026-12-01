import { describe, expect, it } from 'vitest';
import { buildCheckInPrompt } from '../dream-check-ins';

describe('buildCheckInPrompt', () => {
  const prompt = buildCheckInPrompt({ topic: 'Check whether the agenda was written', reason: 'The review moved to Friday' });

  it('carries the follow-up and why it matters', () => {
    expect(prompt).toContain('Follow-up: Check whether the agenda was written');
    expect(prompt).toContain('Why: The review moved to Friday');
  });

  it('has the agent decide, and notify only when a message is worthwhile', () => {
    expect(prompt).toMatch(/decide whether a short message to the person is worthwhile/);
    expect(prompt).toMatch(/If it is: .*call notify_user/);
    expect(prompt).toMatch(/If it is not: .*do not call notify_user/);
  });
});
