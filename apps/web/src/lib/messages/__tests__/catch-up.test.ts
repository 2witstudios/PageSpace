import { describe, expect, it, vi } from 'vitest';
import { MAX_CATCH_UP_PAGES, fetchBackTo, mergeRange, type HistoryPage } from '../catch-up';

interface Row {
  id: string;
  userId: string;
  content: string;
  createdAt: string;
  replyCount?: number;
}

const at = (minute: number) => Date.UTC(2026, 0, 1, 0, minute);
const row = (minute: number, extra: Partial<Row> = {}): Row => ({
  id: `m${minute}`, userId: 'them', content: `m${minute}`, createdAt: new Date(at(minute)).toISOString(), ...extra,
});
const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i));
const ids = (list: readonly Row[]) => list.map((r) => r.id);

const PAGE = 10;
/** A server holding `stored`, answering like the messages route: the newest page before the cursor. */
const server = (stored: Row[]) => vi.fn(async (cursor: string | null): Promise<HistoryPage<Row>> => {
  const before = cursor ? stored.filter((r) => r.createdAt < cursor.split('|')[0]) : stored;
  const page = before.slice(-PAGE);
  return { messages: page, nextCursor: before.length > PAGE ? `${page[0].createdAt}|${page[0].id}` : null };
});
const cursorAt = (minute: number) => `${new Date(at(minute)).toISOString()}|m${minute}`;

describe('fetchBackTo', () => {
  it('given nothing to join, should answer with the latest page only', async () => {
    const page = server(rows(1, 30));
    const range = await fetchBackTo(page, null);
    expect(ids(range.rows)).toEqual(ids(rows(21, 30)));
    expect(range).toMatchObject({ nextCursor: cursorAt(21), joins: false });
    expect(page).toHaveBeenCalledTimes(1);
  });

  it('given a gap inside one page, should ask once', async () => {
    const page = server(rows(1, 30));
    expect(await fetchBackTo(page, at(25))).toMatchObject({ joins: true });
    expect(page).toHaveBeenCalledTimes(1);
  });

  it('given a gap longer than a page, should page back until it joins', async () => {
    const page = server(rows(1, 60));
    const range = await fetchBackTo(page, at(35));
    expect(ids(range.rows)).toEqual(ids(rows(31, 60)));
    expect(range).toMatchObject({ nextCursor: cursorAt(31), joins: true });
    expect(page).toHaveBeenCalledTimes(3);
  });

  it('given the page starts in the same millisecond as the last message seen, should look one page further', async () => {
    // m20 was seen; `missed` was stored just after it, and falls on the page before.
    const missed = row(20, { id: 'missed' });
    const pages: HistoryPage<Row>[] = [
      { messages: [row(20, { id: 'missed-too' }), row(21)], nextCursor: 'second' },
      { messages: [row(19), row(20), missed], nextCursor: 'third' },
    ];
    const range = await fetchBackTo(async (cursor) => pages[cursor === null ? 0 : 1], at(20));
    expect(ids(range.rows)).toEqual(['m19', 'm20', 'missed', 'missed-too', 'm21']);
    expect(range).toMatchObject({ nextCursor: 'third', joins: true });
  });

  it('given the start of the history is reached, should leave nothing older to keep', async () => {
    expect(await fetchBackTo(server(rows(1, 5)), at(3))).toMatchObject({ nextCursor: null, joins: false });
  });

  it('given a gap past the bound, should answer with the latest page and its cursor', async () => {
    const page = server(rows(1, 500));
    const range = await fetchBackTo(page, at(3));
    expect(ids(range.rows)).toEqual(ids(rows(491, 500)));
    expect(range).toMatchObject({ nextCursor: cursorAt(491), joins: false });
    expect(page).toHaveBeenCalledTimes(MAX_CATCH_UP_PAGES);
  });

  it('given it is no longer wanted, should stop paging', async () => {
    const page = server(rows(1, 60));
    await fetchBackTo(page, at(1), () => false);
    expect(page).toHaveBeenCalledTimes(1);
  });
});

describe('mergeRange', () => {
  const merge = (feed: { messages: Row[]; nextCursor: string | null }, range: Parameters<typeof mergeRange<Row>>[1]) =>
    mergeRange(feed, range, (r) => r.userId, (a, b) => a.content === b.content);

  it('should keep rows older than the range and their cursor, and take the rest from the server', () => {
    const merged = merge(
      { messages: rows(1, 20), nextCursor: cursorAt(1) },
      { rows: [row(11), row(13, { content: 'edited', replyCount: 2 }), row(21)], nextCursor: cursorAt(11), joins: true },
    );
    expect(ids(merged.messages)).toEqual([...ids(rows(1, 10)), 'm11', 'm13', 'm21']);
    expect(merged.messages.find((r) => r.id === 'm13')).toMatchObject({ content: 'edited', replyCount: 2 });
    expect(merged.nextCursor).toBe(cursorAt(1));
  });

  it('given the range reaches further back than what is held, should take its cursor', () => {
    const merged = merge({ messages: rows(15, 20), nextCursor: cursorAt(15) }, { rows: rows(11, 21), nextCursor: cursorAt(11), joins: true });
    expect(ids(merged.messages)).toEqual(ids(rows(11, 21)));
    expect(merged.nextCursor).toBe(cursorAt(11));
  });

  it('given a range that does not join, should drop what was held but not the unfinished sends', () => {
    const sending = row(22, { id: 'temp-1', userId: 'me', content: 'sending' });
    const merged = merge({ messages: [...rows(1, 20), sending], nextCursor: null }, { rows: rows(91, 100), nextCursor: cursorAt(91), joins: false });
    expect(ids(merged.messages)).toEqual([...ids(rows(91, 100)), 'temp-1']);
    expect(merged.nextCursor).toBe(cursorAt(91));
  });

  it('given two rows stored in the same moment, should not lose the one the range starts after', () => {
    const twin = row(11, { id: 'z-twin' });
    const merged = merge({ messages: [row(10), twin, row(11)], nextCursor: null }, { rows: [row(11), row(12)], nextCursor: cursorAt(11), joins: true });
    expect(ids(merged.messages)).toEqual(['m10', 'z-twin', 'm11', 'm12']);
  });
});
