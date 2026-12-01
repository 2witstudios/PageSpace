import { describe, expect, it } from 'vitest';
import {
  DREAM_MIN_GAP_MS,
  DREAM_MIN_IDLE_MS,
  decideDream,
  localDateKey,
  localHour,
  nextLocalTime,
  selectDreamCandidates,
  type DreamCandidate,
} from '../dream-schedule';

const HOUR = 60 * 60 * 1000;

/** 03:00 in New York on 1 Dec 2026 (EST, UTC-5). */
const NY_3AM = new Date('2026-12-01T08:00:00Z');

function candidate(overrides: Partial<DreamCandidate> = {}): DreamCandidate {
  return {
    agentPageId: 'agent-1',
    ownerId: 'owner-1',
    timezone: 'America/New_York',
    ownerLastActiveAt: new Date(NY_3AM.getTime() - 6 * HOUR),
    lastDreamStartedAt: new Date(NY_3AM.getTime() - 24 * HOUR),
    lastSucceededDreamStartedAt: new Date(NY_3AM.getTime() - 24 * HOUR),
    lastAgentActivityAt: new Date(NY_3AM.getTime() - 7 * HOUR),
    memoryAvailable: true,
    ...overrides,
  };
}

describe('localHour / localDateKey', () => {
  it('reads the wall clock in the owner\'s timezone', () => {
    expect(localHour(NY_3AM, 'America/New_York')).toBe(3);
    expect(localHour(NY_3AM, 'Asia/Tokyo')).toBe(17);
    expect(localDateKey(NY_3AM, 'America/New_York')).toBe('2026-12-01');
    expect(localDateKey(new Date('2026-12-01T02:00:00Z'), 'America/Los_Angeles')).toBe('2026-11-30');
  });

  it('falls back to UTC for a missing or unknown timezone rather than throwing', () => {
    expect(localHour(NY_3AM, null)).toBe(8);
    expect(localHour(NY_3AM, 'Not/AZone')).toBe(8);
    expect(localDateKey(NY_3AM, 'Not/AZone')).toBe('2026-12-01');
  });
});

describe('decideDream', () => {
  it('dreams an entitled, idle owner with new activity in their local night', () => {
    expect(decideDream(candidate(), NY_3AM)).toEqual({ dream: true });
  });

  it.each([1, 6, 12, 23])('does not dream at local hour %i', (hour) => {
    const now = new Date(Date.UTC(2026, 11, 1, hour + 5));
    expect(decideDream(candidate({
      ownerLastActiveAt: new Date(now.getTime() - 6 * HOUR),
      lastDreamStartedAt: new Date(now.getTime() - 24 * HOUR),
      lastSucceededDreamStartedAt: new Date(now.getTime() - 24 * HOUR),
      lastAgentActivityAt: new Date(now.getTime() - 5 * HOUR),
    }), now)).toEqual({ dream: false, reason: 'not_night' });
  });

  it.each([2, 3, 4, 5])('may dream at local hour %i', (hour) => {
    const now = new Date(Date.UTC(2026, 11, 1, hour + 5));
    expect(decideDream(candidate({
      ownerLastActiveAt: new Date(now.getTime() - 6 * HOUR),
      lastDreamStartedAt: new Date(now.getTime() - 24 * HOUR),
      lastSucceededDreamStartedAt: new Date(now.getTime() - 24 * HOUR),
      lastAgentActivityAt: new Date(now.getTime() - 5 * HOUR),
    }), now)).toEqual({ dream: true });
  });

  it('waits until the owner has been idle for 4 hours', () => {
    const justUnder = candidate({ ownerLastActiveAt: new Date(NY_3AM.getTime() - DREAM_MIN_IDLE_MS + 60_000) });
    expect(decideDream(justUnder, NY_3AM)).toEqual({ dream: false, reason: 'not_idle' });
    const exactly = candidate({ ownerLastActiveAt: new Date(NY_3AM.getTime() - DREAM_MIN_IDLE_MS) });
    expect(decideDream(exactly, NY_3AM)).toEqual({ dream: true });
  });

  it('does not dream an owner who has never been active', () => {
    expect(decideDream(candidate({ ownerLastActiveAt: null }), NY_3AM)).toEqual({ dream: false, reason: 'not_active' });
  });

  it('needs activity with the agent since its last successful dream', () => {
    const stale = candidate({ lastAgentActivityAt: new Date(NY_3AM.getTime() - 30 * HOUR) });
    expect(decideDream(stale, NY_3AM)).toEqual({ dream: false, reason: 'no_new_activity' });
    expect(decideDream(candidate({ lastAgentActivityAt: null }), NY_3AM)).toEqual({ dream: false, reason: 'no_new_activity' });
  });

  it('a first dream needs only some activity with the agent', () => {
    const first = candidate({ lastDreamStartedAt: null, lastSucceededDreamStartedAt: null });
    expect(decideDream(first, NY_3AM)).toEqual({ dream: true });
  });

  it('does not dream twice within 20 hours, counting any attempt that spent', () => {
    const recent = candidate({ lastDreamStartedAt: new Date(NY_3AM.getTime() - DREAM_MIN_GAP_MS + 60_000) });
    expect(decideDream(recent, NY_3AM)).toEqual({ dream: false, reason: 'dreamt_recently' });
    const gapMet = candidate({ lastDreamStartedAt: new Date(NY_3AM.getTime() - DREAM_MIN_GAP_MS) });
    expect(decideDream(gapMet, NY_3AM)).toEqual({ dream: true });
  });

  it('does not dream for an owner whose tier has no memory', () => {
    expect(decideDream(candidate({ memoryAvailable: false }), NY_3AM)).toEqual({ dream: false, reason: 'not_entitled' });
  });

  it('uses UTC night for an owner with no timezone', () => {
    const utc3am = new Date('2026-12-01T03:00:00Z');
    expect(decideDream(candidate({
      timezone: null,
      ownerLastActiveAt: new Date(utc3am.getTime() - 5 * HOUR),
      lastDreamStartedAt: null,
      lastSucceededDreamStartedAt: null,
      lastAgentActivityAt: new Date(utc3am.getTime() - 5 * HOUR),
    }), utc3am)).toEqual({ dream: true });
  });
});

describe('selectDreamCandidates', () => {
  it('keeps only the candidates that should dream, in input order', () => {
    const picked = selectDreamCandidates([
      candidate({ agentPageId: 'a' }),
      candidate({ agentPageId: 'b', memoryAvailable: false }),
      candidate({ agentPageId: 'c', timezone: 'Asia/Tokyo' }),
      candidate({ agentPageId: 'd' }),
    ], NY_3AM);
    expect(picked.map((c) => c.agentPageId)).toEqual(['a', 'd']);
  });
});

describe('nextLocalTime', () => {
  it('returns today at 09:00 local when it is still earlier', () => {
    expect(nextLocalTime(NY_3AM, 'America/New_York', 9).toISOString()).toBe('2026-12-01T14:00:00.000Z');
  });

  it('returns tomorrow at 09:00 local once 09:00 has passed', () => {
    const noon = new Date('2026-12-01T17:00:00Z');
    expect(nextLocalTime(noon, 'America/New_York', 9).toISOString()).toBe('2026-12-02T14:00:00.000Z');
  });

  it('keeps the local wall time across a DST change', () => {
    // 2027-03-14 is the US spring-forward day: 09:00 EDT is 13:00Z.
    const before = new Date('2027-03-14T07:00:00Z');
    expect(nextLocalTime(before, 'America/New_York', 9).toISOString()).toBe('2027-03-14T13:00:00.000Z');
  });

  it('uses UTC for an unknown timezone', () => {
    expect(nextLocalTime(NY_3AM, 'Not/AZone', 9).toISOString()).toBe('2026-12-01T09:00:00.000Z');
  });
});
