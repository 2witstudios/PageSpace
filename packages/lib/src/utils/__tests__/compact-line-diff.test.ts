import { describe, it, expect } from 'vitest';
import {
  computeCompactLineDiff,
  computeFileDiff,
  countFileChanges,
  isCompactLineDiff,
  COMPACT_DIFF_CONTEXT_LINES,
  COMPACT_DIFF_MAX_SIDE_CHARS,
  COMPACT_DIFF_MAX_LINE_CHARS,
} from '../compact-line-diff';

const lines = (n: number, prefix = 'line') => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);

describe('computeCompactLineDiff', () => {
  it('describes a replaced line with surrounding context and the skipped counts', () => {
    const before = lines(20);
    const after = [...before];
    after[9] = 'CHANGED';
    const diff = computeCompactLineDiff(before.join('\n'), after.join('\n'));

    expect(diff).toEqual({
      startLine: 10 - COMPACT_DIFF_CONTEXT_LINES,
      unchangedBefore: 10 - COMPACT_DIFF_CONTEXT_LINES - 1,
      before: ['line 7', 'line 8', 'line 9'],
      removed: ['line 10'],
      added: ['CHANGED'],
      after: ['line 11', 'line 12', 'line 13'],
      unchangedAfter: 20 - 10 - COMPACT_DIFF_CONTEXT_LINES,
      removedCount: 1,
      addedCount: 1,
      oldLineCount: 20,
      newLineCount: 20,
    });
  });

  it('describes a pure insertion', () => {
    const before = lines(5);
    const after = [...before.slice(0, 2), 'new a', 'new b', ...before.slice(2)];
    const diff = computeCompactLineDiff(before.join('\n'), after.join('\n'));
    expect(diff.removed).toEqual([]);
    expect(diff.added).toEqual(['new a', 'new b']);
    expect(diff.before).toEqual(['line 1', 'line 2']);
    expect(diff.after).toEqual(['line 3', 'line 4', 'line 5']);
    expect(diff.unchangedBefore).toBe(0);
    expect(diff.unchangedAfter).toBe(0);
    expect(diff.addedCount).toBe(2);
    expect(diff.removedCount).toBe(0);
  });

  it('describes a pure deletion', () => {
    const before = lines(10);
    const after = [...before.slice(0, 4), ...before.slice(7)];
    const diff = computeCompactLineDiff(before.join('\n'), after.join('\n'));
    expect(diff.removed).toEqual(['line 5', 'line 6', 'line 7']);
    expect(diff.added).toEqual([]);
    expect(diff.removedCount).toBe(3);
    expect(diff.oldLineCount).toBe(10);
    expect(diff.newLineCount).toBe(7);
  });

  it('does not let the common prefix and suffix overlap on repeated lines', () => {
    // old: a a a, new: a a — one line removed; prefix+suffix must not exceed the shorter side.
    const diff = computeCompactLineDiff('a\na\na', 'a\na');
    expect(diff.removedCount).toBe(1);
    expect(diff.addedCount).toBe(0);
    expect(diff.before.length + diff.unchangedBefore + diff.after.length + diff.unchangedAfter).toBe(2);
  });

  it('reports no change for identical content', () => {
    const text = lines(8).join('\n');
    const diff = computeCompactLineDiff(text, text);
    expect(diff.removedCount).toBe(0);
    expect(diff.addedCount).toBe(0);
    expect(diff.removed).toEqual([]);
    expect(diff.added).toEqual([]);
  });

  it('stays bounded when a whole large document is replaced', () => {
    const before = lines(50_000, 'old').join('\n');
    const after = lines(50_000, 'new').join('\n');
    const diff = computeCompactLineDiff(before, after);

    expect(diff.removedCount).toBe(50_000);
    expect(diff.addedCount).toBe(50_000);
    expect(diff.removed.join('\n').length).toBeLessThanOrEqual(COMPACT_DIFF_MAX_SIDE_CHARS);
    expect(diff.added.join('\n').length).toBeLessThanOrEqual(COMPACT_DIFF_MAX_SIDE_CHARS);
    // The shown lines are the leading ones.
    expect(diff.removed[0]).toBe('old 1');
    expect(diff.added[0]).toBe('new 1');
    expect(JSON.stringify(diff).length).toBeLessThan(3 * COMPACT_DIFF_MAX_SIDE_CHARS);
  });

  it('cuts an overlong line and says so', () => {
    const long = 'x'.repeat(COMPACT_DIFF_MAX_LINE_CHARS * 5);
    const diff = computeCompactLineDiff('a\nold\nb', `a\n${long}\nb`);
    expect(diff.added).toHaveLength(1);
    expect(diff.added[0].length).toBeLessThanOrEqual(COMPACT_DIFF_MAX_LINE_CHARS + 40);
    expect(diff.added[0]).toContain('…');
  });

  it('shows where a long line changed, not only its head', () => {
    const head = 'h'.repeat(COMPACT_DIFF_MAX_LINE_CHARS * 2);
    const diff = computeCompactLineDiff(`a\n${head}OLD-TAIL\nb`, `a\n${head}NEW-TAIL\nb`);
    expect(diff.removed[0]).toContain('OLD-TAIL');
    expect(diff.added[0]).toContain('NEW-TAIL');
    expect(diff.removed[0]).not.toBe(diff.added[0]);
    expect(diff.removed[0].startsWith('…')).toBe(true);
    expect(diff.added[0].length).toBeLessThanOrEqual(COMPACT_DIFF_MAX_LINE_CHARS + 60);
  });

  it('cuts overlong context lines too', () => {
    const long = 'c'.repeat(COMPACT_DIFF_MAX_LINE_CHARS * 5);
    const diff = computeCompactLineDiff(`${long}\nold`, `${long}\nnew`);
    expect(diff.before[0].length).toBeLessThanOrEqual(COMPACT_DIFF_MAX_LINE_CHARS + 40);
  });
});

describe('isCompactLineDiff', () => {
  it('accepts a computed diff', () => {
    expect(isCompactLineDiff(computeCompactLineDiff('a', 'b'))).toBe(true);
  });

  it('rejects other values', () => {
    expect(isCompactLineDiff(undefined)).toBe(false);
    expect(isCompactLineDiff('diff')).toBe(false);
    expect(isCompactLineDiff({ removed: 'x' })).toBe(false);
    expect(isCompactLineDiff({ ...computeCompactLineDiff('a', 'b'), added: [1] })).toBe(false);
  });
});

describe('computeFileDiff', () => {
  it('given a new file, shows only its lines, with no blank line for the last newline', () => {
    expect(computeFileDiff('', 'a\nb\n')).toMatchObject({ removed: [], removedCount: 0, added: ['a', 'b'], addedCount: 2, oldLineCount: 0, newLineCount: 2 });
  });

  it('given a file emptied, shows only what was removed', () => {
    expect(computeFileDiff('a\n', '')).toMatchObject({ removed: ['a'], added: [], newLineCount: 0 });
  });

  it('given the same text, reports no change', () => {
    expect(computeFileDiff('a\n', 'a\n')).toMatchObject({ removedCount: 0, addedCount: 0 });
    expect(computeFileDiff('', '')).toMatchObject({ removedCount: 0, addedCount: 0, newLineCount: 0 });
  });

  it('given a newline at the end of only one side, does not count it as a line, and says so', () => {
    expect(computeFileDiff('a\nb', 'a\nb\nc\n')).toMatchObject({ added: ['c'], addedCount: 1, removedCount: 0, finalNewline: 'added' });
    expect(computeFileDiff('a\n', 'a')).toMatchObject({ addedCount: 0, removedCount: 0, finalNewline: 'removed' });
    expect(computeFileDiff('a\n', 'b\n')).not.toHaveProperty('finalNewline');
    expect(computeFileDiff('', 'a\n')).not.toHaveProperty('finalNewline');
  });

  it('given a blank line added at the end, counts it', () => {
    expect(computeFileDiff('a\n', 'a\n\n')).toMatchObject({ added: [''], addedCount: 1 });
  });
});

describe('countFileChanges', () => {
  it('counts the lines that changed, not the ones between them', () => {
    expect(countFileChanges('a\nb\nc\n', 'A\nb\nC\nd\n')).toEqual({ added: 3, removed: 2 });
    expect(countFileChanges('', 'a\nb\n')).toEqual({ added: 2, removed: 0 });
    expect(countFileChanges('a\n', 'a\n')).toEqual({ added: 0, removed: 0 });
    expect(countFileChanges('a\na\n', 'a\n')).toEqual({ added: 0, removed: 1 });
  });
});
