import { describe, it, expect } from 'vitest';
import { formatWakeupWhen, pendingWakeupsChipLabel, wakeupScheduleText, wakeupTurnLabel } from '../wakeup-display';
import type { WakeupListItem } from '../wakeup-shared';

// Monday 30 Nov 2026, 14:02 UTC.
const now = new Date('2026-11-30T14:02:00.000Z');
const opts = { now, locale: 'en-GB', timeZone: 'UTC' };

const item = (over: Partial<WakeupListItem>): WakeupListItem => ({
  id: 'w',
  kind: 'at',
  prompt: 'p',
  status: 'pending',
  createdBy: 'agent',
  fireAt: '2026-12-03T09:00:00.000Z',
  expiresAt: null,
  createdAt: '2026-11-30T14:00:00.000Z',
  conversationId: 'c',
  conversationTitle: null,
  agentPageId: 'a',
  agentTitle: 'Imago',
  watchTarget: null,
  pendingChangeCount: 0,
  quiet: null,
  ...over,
});

describe('formatWakeupWhen', () => {
  it('should say today, tomorrow, a weekday within the week, or a date', () => {
    expect(formatWakeupWhen('2026-11-30T16:30:00.000Z', opts)).toBe('today 16:30');
    expect(formatWakeupWhen('2026-12-01T09:00:00.000Z', opts)).toBe('tomorrow 09:00');
    expect(formatWakeupWhen('2026-12-03T09:00:00.000Z', opts)).toBe('Thu 09:00');
    expect(formatWakeupWhen('2026-12-14T09:00:00.000Z', opts)).toBe('Mon 14 Dec, 09:00');
  });

  it('should use the viewer\'s timezone', () => {
    expect(formatWakeupWhen('2026-12-01T01:00:00.000Z', { ...opts, timeZone: 'America/Los_Angeles' })).toBe('today 17:00');
  });
});

describe('wakeupTurnLabel', () => {
  it('given a timed wakeup, should read "Scheduled wakeup — set Mon 14:02"', () => {
    expect(
      wakeupTurnLabel(
        { wakeupId: 'w', kind: 'at', setAt: '2026-11-30T14:02:00.000Z', createdBy: 'agent', prompt: 'p', changes: [], overflow: 0, targetTitles: [] },
        { ...opts, now: new Date('2026-12-02T10:00:00.000Z') },
      ),
    ).toBe('Scheduled wakeup — set Mon 14:02');
  });

  it('given a dream\'s watch, should count its changes and say where it came from', () => {
    expect(
      wakeupTurnLabel(
        {
          wakeupId: 'w', kind: 'watch', setAt: '2026-11-30T14:02:00.000Z', createdBy: 'dream', prompt: 'p',
          changes: [{ at: 'x', actor: 'A', operation: 'update', pageId: 'p', title: 'T' }], overflow: 2, targetTitles: [],
        },
        opts,
      ),
    ).toBe('Watch triggered — 3 changes · set today 14:02 during a dream');
  });

  it('given no label data, should still say it was scheduled', () => {
    expect(wakeupTurnLabel(null, opts)).toBe('Scheduled wakeup');
  });
});

describe('pendingWakeupsChipLabel', () => {
  it('should lead with the soonest timed wakeup and count the rest', () => {
    expect(
      pendingWakeupsChipLabel('Imago', [item({ id: '2', fireAt: '2026-12-14T09:00:00.000Z' }), item({ id: '1' }), item({ id: '3', kind: 'watch', fireAt: null, watchTarget: 'Page Roadmap' })], opts),
    ).toBe('Imago will check back Thu 09:00 · +2 more');
  });

  it('given only a watch, should say what it watches', () => {
    expect(pendingWakeupsChipLabel('Imago', [item({ kind: 'watch', fireAt: null, watchTarget: 'Page Roadmap' })], opts)).toBe('Imago is watching Page Roadmap');
  });

  it('should lead with a watch that gets changes, and say so when every watch is quiet', () => {
    const quiet = item({ id: '1', kind: 'watch', fireAt: null, watchTarget: 'Page Roadmap', quiet: 'not-in-drive' });
    const live = item({ id: '2', kind: 'watch', fireAt: null, watchTarget: 'Page Budget' });
    expect(pendingWakeupsChipLabel('Imago', [quiet, live], opts)).toBe('Imago is watching Page Budget · +1 more');
    expect(pendingWakeupsChipLabel('Imago', [quiet], opts)).toBe('Quiet watch · Page Roadmap');
    expect(pendingWakeupsChipLabel('Imago', [{ ...quiet, watchTarget: null }, { ...quiet, id: '3' }], opts)).toBe('Quiet watch · +1 more');
  });

  it('given nothing pending, should render no chip', () => {
    expect(pendingWakeupsChipLabel('Imago', [], opts)).toBeNull();
  });
});

describe('wakeupScheduleText', () => {
  it('should say why a watch is quiet, and not that changes are coming', () => {
    const quiet = (bar: WakeupListItem['quiet']) =>
      wakeupScheduleText(item({ kind: 'watch', fireAt: '2026-11-30T14:04:00.000Z', pendingChangeCount: 2, expiresAt: '2026-12-07T14:02:00.000Z', quiet: bar }), opts);
    expect(quiet('not-in-drive')).toBe("Quiet · the agent isn't in that drive · until Mon 7 Dec, 14:02");
    expect(quiet('in-trash')).toBe('Quiet · its drive is in the trash · until Mon 7 Dec, 14:02');
    expect(quiet('imago-off')).toBe('Quiet · Imago is off in that drive · until Mon 7 Dec, 14:02');
    expect(quiet('not-their-imago')).toBe('Quiet · this Imago works only for the person it belongs to · until Mon 7 Dec, 14:02');
  });

  it('should describe a timed wakeup and a watch', () => {
    expect(wakeupScheduleText(item({}), opts)).toBe('Fires Thu 09:00');
    expect(
      wakeupScheduleText(item({ kind: 'watch', fireAt: '2026-11-30T14:04:00.000Z', pendingChangeCount: 2, expiresAt: '2026-12-07T14:02:00.000Z' }), opts),
    ).toBe('Watching · 2 changes queued · fires today 14:04 · until Mon 7 Dec, 14:02');
  });
});
