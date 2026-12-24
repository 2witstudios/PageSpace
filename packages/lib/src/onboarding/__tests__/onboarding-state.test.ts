import { describe, expect, test, beforeEach, vi } from 'vitest';

const findFirst = vi.fn();
const setSpy = vi.fn();
const whereSpy = vi.fn();

vi.mock('@pagespace/db/db', () => ({
  db: {
    query: { users: { findFirst: (...args: unknown[]) => findFirst(...args) } },
    update: () => ({
      set: (values: unknown) => {
        setSpy(values);
        return { where: (clause: unknown) => whereSpy(clause) };
      },
    }),
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((field: unknown, value: unknown) => ({ op: 'eq', field, value })),
  and: vi.fn((...clauses: unknown[]) => ({ op: 'and', clauses })),
  isNull: vi.fn((field: unknown) => ({ op: 'isNull', field })),
}));
vi.mock('@pagespace/db/schema/auth', () => ({
  users: { id: 'id', onboardingCompletedAt: 'onboardingCompletedAt', onboardingConversationId: 'onboardingConversationId' },
}));
vi.mock('@pagespace/db/schema/conversations', () => ({ conversations: {} }));
vi.mock('@pagespace/db/schema/core', () => ({ pages: {} }));
vi.mock('@pagespace/db/schema/user-builtin-agents', () => ({ userBuiltinAgents: {} }));

import { getOnboardingState, isFirstConversation, markOnboardingComplete } from '../onboarding-state';
import { isNull } from '@pagespace/db/operators';

beforeEach(() => {
  vi.clearAllMocks();
});

// Which conversations count, and starting one, need real rows and a real lock:
// onboarding-start.integration.test.ts.
describe('getOnboardingState', () => {
  test('given no stamp, should report not completed, so a new user sees the flow', async () => {
    findFirst.mockResolvedValue({ onboardingCompletedAt: null, onboardingConversationId: null });
    await expect(getOnboardingState('u1')).resolves.toEqual({ completed: false, conversationId: null });
  });

  test('given a stamp, should report completed, so a returning user never sees it again', async () => {
    findFirst.mockResolvedValue({ onboardingCompletedAt: new Date('2026-01-01'), onboardingConversationId: null });
    await expect(getOnboardingState('u1')).resolves.toEqual({ completed: true, conversationId: null });
  });

  test('given an unresolvable user, should report completed rather than onboard a ghost', async () => {
    findFirst.mockResolvedValue(undefined);
    await expect(getOnboardingState('nobody')).resolves.toEqual({ completed: true, conversationId: null });
  });
});

describe('isFirstConversation', () => {
  const started = { onboardingCompletedAt: null, onboardingConversationId: 'c1' };

  test('given the recorded conversation before onboarding is finished, should be true', () => {
    expect(isFirstConversation(started, 'c1')).toBe(true);
  });

  test('given any other conversation of theirs, should be false', () => {
    expect(isFirstConversation(started, 'c2')).toBe(false);
  });

  test('given onboarding finished or skipped, should be false even in the recorded conversation', () => {
    expect(isFirstConversation({ ...started, onboardingCompletedAt: new Date() }, 'c1')).toBe(false);
  });

  test('given a person who has not started, or no user row, should be false', () => {
    expect(isFirstConversation({ onboardingCompletedAt: null, onboardingConversationId: null }, 'c1')).toBe(false);
    expect(isFirstConversation(undefined, 'c1')).toBe(false);
  });
});

describe('markOnboardingComplete', () => {
  test('writes a timestamp', async () => {
    await markOnboardingComplete('u1');
    expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({ onboardingCompletedAt: expect.any(Date) }));
  });

  test('given a new person finishing onboarding, should also settle the switch notice: they never knew classic', async () => {
    await markOnboardingComplete('u1');
    const [values] = setSpy.mock.calls[0] as [{ onboardingCompletedAt: Date; switchNoticeDismissedAt: Date }];
    expect(values.switchNoticeDismissedAt).toBe(values.onboardingCompletedAt);
  });

  test('guards the write with IS NULL so a second call never moves the first completion', async () => {
    await markOnboardingComplete('u1');
    // The guard is the whole idempotency mechanism: without it, every dismissal
    // would rewrite the stamp and the recorded moment would be the LAST one.
    expect(isNull).toHaveBeenCalledWith('onboardingCompletedAt');
    expect(whereSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        op: 'and',
        clauses: expect.arrayContaining([
          expect.objectContaining({ op: 'isNull', field: 'onboardingCompletedAt' }),
        ]),
      }),
    );
  });
});
