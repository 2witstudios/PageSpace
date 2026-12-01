import { describe, it, expect } from 'vitest';
import {
  DEFAULT_AGENT_MESSAGE_PREFERENCES,
  decideAgentMessageDelivery,
  isWithinQuietHours,
  localDateKey,
  needsDailyCapCheck,
  nextLocalTimeAfter,
  parseClockTime,
  resolveAgentMessagePreferences,
  resolveTimezone,
  validateAgentMessagePreferencesPatch,
} from '../agent-message-policy';

const at = (iso: string) => new Date(iso);
const prefs = (overrides: Partial<typeof DEFAULT_AGENT_MESSAGE_PREFERENCES> = {}) => ({
  ...DEFAULT_AGENT_MESSAGE_PREFERENCES,
  ...overrides,
});

describe('resolveAgentMessagePreferences', () => {
  it('given no row, should be on with quiet hours 22:00–08:00 and a cap of 5', () => {
    expect(resolveAgentMessagePreferences(undefined)).toEqual({
      agentMessagesEnabled: true,
      quietHoursEnabled: true,
      quietHoursStart: '22:00',
      quietHoursEnd: '08:00',
      dailyCap: 5,
    });
    expect(resolveAgentMessagePreferences(null)).toEqual(DEFAULT_AGENT_MESSAGE_PREFERENCES);
  });

  it('given a stored row, should honour it', () => {
    const row = { agentMessagesEnabled: false, quietHoursEnabled: false, quietHoursStart: '23:30', quietHoursEnd: '06:15', dailyCap: 12 };
    expect(resolveAgentMessagePreferences(row)).toEqual(row);
  });

  it('given a corrupt stored clock or cap, should fall back to the default for that field only', () => {
    const row = { agentMessagesEnabled: true, quietHoursEnabled: true, quietHoursStart: 'late', quietHoursEnd: '07:00', dailyCap: 99 };
    expect(resolveAgentMessagePreferences(row)).toEqual({ ...row, quietHoursStart: '22:00', dailyCap: 5 });
  });
});

describe('resolveTimezone', () => {
  it('given a valid IANA zone, should keep it', () => {
    expect(resolveTimezone('America/New_York')).toBe('America/New_York');
  });
  it('given nothing or garbage, should fall back to UTC', () => {
    expect(resolveTimezone(null)).toBe('UTC');
    expect(resolveTimezone('')).toBe('UTC');
    expect(resolveTimezone('Mars/Olympus_Mons')).toBe('UTC');
  });
});

describe('parseClockTime', () => {
  it('given HH:MM, should return minutes since midnight', () => {
    expect(parseClockTime('00:00')).toBe(0);
    expect(parseClockTime('08:30')).toBe(510);
    expect(parseClockTime('23:59')).toBe(1439);
  });
  it('given anything else, should return null', () => {
    expect(parseClockTime('24:00')).toBeNull();
    expect(parseClockTime('8:30')).toBeNull();
    expect(parseClockTime('08:60')).toBeNull();
    expect(parseClockTime('noon')).toBeNull();
  });
});

describe('localDateKey', () => {
  it('given an instant, should name the local calendar day in that timezone', () => {
    // 2026-03-10T03:00Z is still the 9th in New York (UTC-4 after DST? no: EDT starts 8 Mar → UTC-4).
    expect(localDateKey(at('2026-03-10T03:00:00Z'), 'America/New_York')).toBe('2026-03-09');
    expect(localDateKey(at('2026-03-10T03:00:00Z'), 'Asia/Tokyo')).toBe('2026-03-10');
    expect(localDateKey(at('2026-03-10T03:00:00Z'), 'UTC')).toBe('2026-03-10');
  });
});

describe('isWithinQuietHours', () => {
  it('given a window that wraps past midnight, should be quiet late at night and early in the morning', () => {
    // Europe/London in winter is UTC+0.
    expect(isWithinQuietHours(at('2026-01-15T23:30:00Z'), 'Europe/London', '22:00', '08:00')).toBe(true);
    expect(isWithinQuietHours(at('2026-01-15T03:00:00Z'), 'Europe/London', '22:00', '08:00')).toBe(true);
    expect(isWithinQuietHours(at('2026-01-15T07:59:00Z'), 'Europe/London', '22:00', '08:00')).toBe(true);
  });

  it('given a wrapping window, should not be quiet during the day, and the end minute is no longer quiet', () => {
    expect(isWithinQuietHours(at('2026-01-15T08:00:00Z'), 'Europe/London', '22:00', '08:00')).toBe(false);
    expect(isWithinQuietHours(at('2026-01-15T14:00:00Z'), 'Europe/London', '22:00', '08:00')).toBe(false);
    expect(isWithinQuietHours(at('2026-01-15T21:59:00Z'), 'Europe/London', '22:00', '08:00')).toBe(false);
  });

  it('given a same-day window, should be quiet only between start and end', () => {
    expect(isWithinQuietHours(at('2026-01-15T13:00:00Z'), 'UTC', '12:00', '14:00')).toBe(true);
    expect(isWithinQuietHours(at('2026-01-15T11:59:00Z'), 'UTC', '12:00', '14:00')).toBe(false);
    expect(isWithinQuietHours(at('2026-01-15T14:00:00Z'), 'UTC', '12:00', '14:00')).toBe(false);
  });

  it('given the timezone, should judge the LOCAL clock, not UTC', () => {
    // 14:00Z is 23:00 in Tokyo (quiet) and 09:00 in New York in January (not quiet).
    expect(isWithinQuietHours(at('2026-01-15T14:00:00Z'), 'Asia/Tokyo', '22:00', '08:00')).toBe(true);
    expect(isWithinQuietHours(at('2026-01-15T14:00:00Z'), 'America/New_York', '22:00', '08:00')).toBe(false);
  });

  it('given a start equal to the end, should have no quiet window', () => {
    expect(isWithinQuietHours(at('2026-01-15T03:00:00Z'), 'UTC', '08:00', '08:00')).toBe(false);
  });
});

describe('nextLocalTimeAfter', () => {
  it('given a time later today, should return today at that local time', () => {
    // 2026-01-15T03:00Z = 22:00 on the 14th in New York (UTC-5): 08:00 local on the 15th = 13:00Z.
    expect(nextLocalTimeAfter(at('2026-01-15T03:00:00Z'), 'America/New_York', 8 * 60).toISOString()).toBe('2026-01-15T13:00:00.000Z');
  });

  it('given a time already passed today, should return tomorrow at that local time', () => {
    expect(nextLocalTimeAfter(at('2026-01-15T10:00:00Z'), 'UTC', 8 * 60).toISOString()).toBe('2026-01-16T08:00:00.000Z');
  });

  it('given the night DST starts (clocks jump forward), should land on the new offset', () => {
    // New York springs forward 2026-03-08 02:00 → 03:00 (EST -5 → EDT -4).
    // 23:00 EST on the 7th = 04:00Z on the 8th; 08:00 EDT on the 8th = 12:00Z.
    expect(nextLocalTimeAfter(at('2026-03-08T04:00:00Z'), 'America/New_York', 8 * 60).toISOString()).toBe('2026-03-08T12:00:00.000Z');
  });

  it('given the night DST ends (clocks fall back), should land on the new offset', () => {
    // New York falls back 2026-11-01 02:00 → 01:00 (EDT -4 → EST -5).
    // 23:00 EDT on Oct 31 = 03:00Z on Nov 1; 08:00 EST on Nov 1 = 13:00Z.
    expect(nextLocalTimeAfter(at('2026-11-01T03:00:00Z'), 'America/New_York', 8 * 60).toISOString()).toBe('2026-11-01T13:00:00.000Z');
  });

  it('given a local time that does not exist (inside the spring-forward gap), should land just after the gap', () => {
    // 02:30 on 2026-03-08 does not exist in New York; the first real instant after it is 03:00 EDT = 07:00Z.
    expect(nextLocalTimeAfter(at('2026-03-08T05:00:00Z'), 'America/New_York', 2 * 60 + 30).toISOString()).toBe('2026-03-08T07:00:00.000Z');
  });
});

describe('decideAgentMessageDelivery', () => {
  const daytimeLondon = at('2026-01-15T14:00:00Z');
  const nightLondon = at('2026-01-15T23:00:00Z');

  it('given messages on and a daytime call within the cap, should deliver', () => {
    expect(decideAgentMessageDelivery({ preferences: prefs(), timezone: 'Europe/London', now: daytimeLondon, withinDailyCap: true }))
      .toEqual({ outcome: 'delivered', reason: 'sent', localDate: '2026-01-15' });
  });

  it('given the person opted out, should drop with reason opted_out even within the cap and outside quiet hours', () => {
    expect(decideAgentMessageDelivery({ preferences: prefs({ agentMessagesEnabled: false }), timezone: 'Europe/London', now: daytimeLondon, withinDailyCap: true }))
      .toEqual({ outcome: 'dropped', reason: 'opted_out', localDate: '2026-01-15' });
  });

  it('given the daily cap is spent, should drop with reason daily_cap', () => {
    expect(decideAgentMessageDelivery({ preferences: prefs(), timezone: 'Europe/London', now: daytimeLondon, withinDailyCap: false }))
      .toEqual({ outcome: 'dropped', reason: 'daily_cap', localDate: '2026-01-15' });
  });

  it('given a call during quiet hours, should hold it until quiet hours end', () => {
    expect(decideAgentMessageDelivery({ preferences: prefs(), timezone: 'Europe/London', now: nightLondon, withinDailyCap: true }))
      .toEqual({ outcome: 'held', reason: 'quiet_hours', localDate: '2026-01-15', releaseAt: at('2026-01-16T08:00:00Z') });
  });

  it('given quiet hours turned off, should deliver at night', () => {
    expect(decideAgentMessageDelivery({ preferences: prefs({ quietHoursEnabled: false }), timezone: 'Europe/London', now: nightLondon, withinDailyCap: true }).outcome)
      .toBe('delivered');
  });

  it('given quiet hours and a spent cap together, should drop (the cap wins over holding)', () => {
    expect(decideAgentMessageDelivery({ preferences: prefs(), timezone: 'Europe/London', now: nightLondon, withinDailyCap: false }).outcome)
      .toBe('dropped');
  });
});

describe('needsDailyCapCheck', () => {
  it('should spend the cap only for a person who has not opted out', () => {
    expect(needsDailyCapCheck(prefs())).toBe(true);
    expect(needsDailyCapCheck(prefs({ agentMessagesEnabled: false }))).toBe(false);
  });
});

describe('validateAgentMessagePreferencesPatch', () => {
  it('given valid fields, should return just those fields', () => {
    expect(validateAgentMessagePreferencesPatch({ agentMessagesEnabled: false, dailyCap: 20, quietHoursStart: '21:00' }))
      .toEqual({ patch: { agentMessagesEnabled: false, dailyCap: 20, quietHoursStart: '21:00' } });
  });

  it('given a cap outside 1–20 or not an integer, should refuse', () => {
    expect(validateAgentMessagePreferencesPatch({ dailyCap: 0 })).toHaveProperty('error');
    expect(validateAgentMessagePreferencesPatch({ dailyCap: 21 })).toHaveProperty('error');
    expect(validateAgentMessagePreferencesPatch({ dailyCap: 2.5 })).toHaveProperty('error');
  });

  it('given a malformed clock, a wrong type, an unknown key or an empty body, should refuse', () => {
    expect(validateAgentMessagePreferencesPatch({ quietHoursEnd: '8am' })).toHaveProperty('error');
    expect(validateAgentMessagePreferencesPatch({ agentMessagesEnabled: 'no' })).toHaveProperty('error');
    expect(validateAgentMessagePreferencesPatch({ userId: 'someone-else' })).toHaveProperty('error');
    expect(validateAgentMessagePreferencesPatch({})).toHaveProperty('error');
    expect(validateAgentMessagePreferencesPatch(null)).toHaveProperty('error');
  });
});
