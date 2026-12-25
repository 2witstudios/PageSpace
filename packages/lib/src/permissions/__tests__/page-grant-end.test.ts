import { describe, expect, it } from 'vitest';
import { grantStillLive } from '../guest-holds';
import { grantHasEnded, recordedDate } from '../page-grant-end';

const DAY = new Date('2031-05-06T07:08:09.000Z');

describe('the recorded end date of a page grant', () => {
  it.each([[null, null], [undefined, null], [DAY, DAY], [DAY.toISOString(), DAY]])('reads %s', (value, expected) => {
    expect(recordedDate(value)).toEqual(expected);
  });

  it.each(['', 'soon', new Date('soon'), {}])('refuses %j, which is no date, instead of reading none', (value) => {
    expect(() => recordedDate(value)).toThrow('not a date');
    expect(() => grantStillLive(value)).toThrow('not a date');
  });

  it('tells whether a grant has ended', () => {
    expect([null, new Date(Date.now() + 60_000), new Date(Date.now() - 1)].map(grantHasEnded)).toEqual([false, false, true]);
  });
});
