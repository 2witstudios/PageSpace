import { describe, expect, it } from 'vitest';
import { hideDeleted, isGone, isOnScreen, showEdit, showStoredEdit, undoDelete, undoEdit, withoutMessage, type UnsavedMarks } from '../unsaved-change';

interface Row extends UnsavedMarks {
  id: string;
  content: string;
  editedAt: string | null;
  reactions: string[];
}
const start: Row[] = [
  { id: 'm1', content: 'one', editedAt: null, reactions: [] },
  { id: 'm2', content: 'two', editedAt: null, reactions: [] },
];
const edit = (rows: Row[], name: string) => showEdit(rows, 'm1', name, { content: name, editedAt: name });
const text = (rows: Row[]) => rows.map((row) => row.content);
const react = (rows: Row[]) => rows.map((row) => ({ ...row, reactions: ['👍'] }));

describe('a refused edit', () => {
  it('should put back the text and the edit time, and nothing else', () => {
    const [row] = undoEdit(react(edit(start, 'A')), 'm1', 'A');
    expect(row).toMatchObject({ content: 'one', editedAt: null, reactions: ['👍'] });
  });

  it('given a stored edit arrived since, should leave that', () => {
    const rows = showStoredEdit(edit(start, 'A'), 'm1', { content: 'theirs' });
    expect(text(undoEdit(rows, 'm1', 'A'))).toEqual(['theirs', 'two']);
  });

  it('given a later edit was made over it, should leave that and put back the text before both if it is refused too', () => {
    const later = undoEdit(edit(edit(start, 'A'), 'B'), 'm1', 'A');
    expect(text(later)).toEqual(['B', 'two']);
    expect(undoEdit(later, 'm1', 'B')[0]).toMatchObject({ content: 'one', editedAt: null });
  });

  it('given the later edit is refused first, should show the earlier one until that is refused', () => {
    const earlier = undoEdit(edit(edit(start, 'A'), 'B'), 'm1', 'B');
    expect(text(earlier)).toEqual(['A', 'two']);
    expect(text(undoEdit(earlier, 'm1', 'A'))).toEqual(['one', 'two']);
  });

  it('given three edits, should take out the first', () => {
    const rows = undoEdit(edit(edit(edit(start, 'A'), 'B'), 'C'), 'm1', 'A');
    expect(text(undoEdit(undoEdit(rows, 'm1', 'C'), 'm1', 'B'))).toEqual(['one', 'two']);
  });

  it('given the edit was made twice, should be undone once', () => {
    expect(text(undoEdit(edit(edit(start, 'A'), 'A'), 'm1', 'A'))).toEqual(['one', 'two']);
  });

  it('given a refresh brought the message again, should leave the server’s text', () => {
    expect(text(undoEdit([{ ...start[0], content: 'fresh' }], 'm1', 'A'))).toEqual(['fresh']);
  });
});

describe('a refused deletion', () => {
  it('should show the message in its place, with what arrived meanwhile', () => {
    const hidden = react(hideDeleted(start, 'm1'));
    expect(text(hidden.filter(isOnScreen))).toEqual(['two']);
    const back = undoDelete(hidden, 'm1');
    expect(text(back.filter(isOnScreen))).toEqual(['one', 'two']);
    expect(back[0].reactions).toEqual(['👍']);
  });

  it('given it was deleted elsewhere since, should not bring it back', () => {
    expect(text(undoDelete(withoutMessage(hideDeleted(start, 'm1'), 'm1'), 'm1'))).toEqual(['two']);
  });

  it('should know an answer that says the message is gone', () => {
    expect(isGone(Object.assign(new Error('Message not found'), { status: 404 }))).toBe(true);
    expect(isGone(Object.assign(new Error('busy'), { status: 503 }))).toBe(false);
    expect(isGone(new Error('offline'))).toBe(false);
  });
});
