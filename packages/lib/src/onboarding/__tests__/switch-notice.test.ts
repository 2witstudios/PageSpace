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
  users: { id: 'id', onboardingCompletedAt: 'onboardingCompletedAt', switchNoticeDismissedAt: 'switchNoticeDismissedAt' },
}));

import { dismissSwitchNotice, shouldShowSwitchNotice } from '../switch-notice';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('shouldShowSwitchNotice', () => {
  test('given a person who used PageSpace before and never dismissed the card, should show it', async () => {
    findFirst.mockResolvedValue({ onboardingCompletedAt: new Date('2026-01-01'), switchNoticeDismissedAt: null });
    await expect(shouldShowSwitchNotice('u1')).resolves.toBe(true);
  });

  test('given a dismissal, should never show it again', async () => {
    findFirst.mockResolvedValue({ onboardingCompletedAt: new Date('2026-01-01'), switchNoticeDismissedAt: new Date('2026-12-21') });
    await expect(shouldShowSwitchNotice('u1')).resolves.toBe(false);
  });

  test('given a new person still in first-run onboarding, should leave the card out: they never knew classic', async () => {
    findFirst.mockResolvedValue({ onboardingCompletedAt: null, switchNoticeDismissedAt: null });
    await expect(shouldShowSwitchNotice('u1')).resolves.toBe(false);
  });

  test('given an unresolvable user, should show nothing', async () => {
    findFirst.mockResolvedValue(undefined);
    await expect(shouldShowSwitchNotice('nobody')).resolves.toBe(false);
  });
});

describe('dismissSwitchNotice', () => {
  test('given a dismissal, should stamp it once, guarded by IS NULL so a second call never moves it', async () => {
    await dismissSwitchNotice('u1');
    expect(setSpy).toHaveBeenCalledWith({ switchNoticeDismissedAt: expect.any(Date) });
    expect(whereSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        op: 'and',
        clauses: expect.arrayContaining([
          expect.objectContaining({ op: 'eq', field: 'id', value: 'u1' }),
          expect.objectContaining({ op: 'isNull', field: 'switchNoticeDismissedAt' }),
        ]),
      }),
    );
  });
});
