import { describe, expect, it } from 'vitest';
import { mergeSnapshot } from '../merge-snapshot';

interface Row {
  id: string;
  senderId: string;
  content: string;
  createdAt: string;
  clientNonce?: string;
}

const row = (id: string, minute: number, extra: Partial<Row> = {}): Row => ({
  id,
  senderId: 'them',
  content: id,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
  ...extra,
});
const merge = (held: Row[], snapshot: Row[]) =>
  mergeSnapshot(held, snapshot, (r) => r.senderId, (a, b) => a.content === b.content);
const ids = (rows: Row[]) => rows.map((r) => r.id);

describe('mergeSnapshot', () => {
  it('given messages sent while away, should add them in order, once', () => {
    expect(ids(merge([row('a', 1), row('b', 2)], [row('a', 1), row('b', 2), row('c', 3)]))).toEqual(['a', 'b', 'c']);
  });

  it('given an edit and a deletion while away, should show what the server has', () => {
    const merged = merge([row('a', 1), row('b', 2)], [row('a', 1, { content: 'edited' })]);
    expect(merged).toEqual([row('a', 1, { content: 'edited' })]);
  });

  it('given a send the server has not stored, should keep it last', () => {
    const pending = row('temp-1', 2, { senderId: 'me', content: 'on its way', clientNonce: 'n1' });
    expect(ids(merge([row('a', 1), pending], [row('a', 1), row('b', 3)]))).toEqual(['a', 'b', 'temp-1']);
  });

  it('given a send the server stored but has not answered, should show it once', () => {
    const pending = row('temp-1', 2, { senderId: 'me', content: 'hi', clientNonce: 'n1' });
    expect(ids(merge([row('a', 1), pending], [row('a', 1), row('b', 2, { senderId: 'me', content: 'hi' })]))).toEqual(['a', 'b']);
  });

  it('given two equal sends of which one is stored, should keep the other', () => {
    const send = (id: string) => row(id, 2, { senderId: 'me', content: 'hi' });
    expect(ids(merge([send('temp-1'), send('temp-2')], [send('b')]))).toEqual(['b', 'temp-2']);
  });

  it('given an earlier message of the same text, should not take it for the send', () => {
    const earlier = row('a', 1, { senderId: 'me', content: 'hi' });
    const pending = row('temp-1', 2, { senderId: 'me', content: 'hi' });
    expect(ids(merge([earlier, pending], [earlier]))).toEqual(['a', 'temp-1']);
  });

  it('given an empty snapshot, should keep only what is being sent', () => {
    expect(ids(merge([row('a', 1), row('temp-1', 2)], []))).toEqual(['temp-1']);
  });
});
