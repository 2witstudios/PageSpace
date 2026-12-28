import { describe, expect, it } from 'vitest';
import { pageOf, parseMessageCursor } from '../message-cursor';

describe('parseMessageCursor', () => {
  it('should keep every microsecond', () => {
    expect(parseMessageCursor('2026-01-05T09:00:00.123456Z|m1')).toEqual({ createdAt: '2026-01-05T09:00:00.123456Z', id: 'm1', cut: false });
    expect(parseMessageCursor('2026-01-05T09:00:00.123000Z|m1')).toMatchObject({ createdAt: '2026-01-05T09:00:00.123000Z', cut: false });
  });

  it('should read the older format, and know that its time was cut', () => {
    expect(parseMessageCursor('2026-01-05T09:00:00.123Z|m1')).toEqual({ createdAt: '2026-01-05T09:00:00.123000Z', id: 'm1', cut: true });
    expect(parseMessageCursor('2026-01-05T09:00:00Z|m1')).toMatchObject({ createdAt: '2026-01-05T09:00:00.000000Z', cut: true });
  });

  it.each(['', 'no separator', 'not a date|m1', '2026-01-05T09:00:00.123Z|', '+012026-01-05T09:00:00.123Z|m1'])('should refuse %j', (text) => {
    expect(parseMessageCursor(text)).toBeNull();
  });
});

describe('pageOf', () => {
  const rows = ['a', 'b', 'c'].map((id) => ({ id, cursor: `at|${id}` }));

  it('given one row more than the page, should leave it off and point at the last one on it', () => {
    expect(pageOf(rows, 2)).toEqual({ messages: [{ id: 'a' }, { id: 'b' }], hasMore: true, nextCursor: 'at|b' });
  });

  it('given no more rows than the page holds, should have no next page', () => {
    expect(pageOf(rows, 3)).toEqual({ messages: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], hasMore: false, nextCursor: null });
    expect(pageOf([], 3)).toEqual({ messages: [], hasMore: false, nextCursor: null });
  });
});
