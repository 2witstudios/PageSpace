/**
 * A compact, capped line diff of one edit: what a page-write or sandbox
 * file-write tool result stores instead of the full before/after text (CHAT-5).
 *
 * `replace_lines`, `insert_content` and `copy_content` used to return the
 * whole document twice (`oldContent` and `newContent`) so the chat card could
 * draw a diff. Both copies were stored in the message row on every edit and
 * loaded back by every client, though the full text is re-fetchable from the
 * page's versions. This keeps only the changed region, a few context lines,
 * and the counts. It is computed when the tool runs, against the same
 * normalized texts the card used to diff.
 *
 * The diff is the common-prefix/common-suffix trim of the two line lists: one
 * hunk, exact for a line edit, insertion or copy. Shown lines are capped per
 * side (COMPACT_DIFF_MAX_SIDE_CHARS) and per line (COMPACT_DIFF_MAX_LINE_CHARS);
 * the true sizes stay in `removedCount` / `addedCount`.
 *
 * Pure and dependency-free: the server builds it, the chat card renders it.
 */

/** Unchanged lines shown on each side of the change. */
export const COMPACT_DIFF_CONTEXT_LINES = 3;

/** Most characters of removed (and, separately, added) lines kept. */
export const COMPACT_DIFF_MAX_SIDE_CHARS = 12_000;

/** Longest a single shown line may be before it is cut. */
export const COMPACT_DIFF_MAX_LINE_CHARS = 2_000;

export interface CompactLineDiff {
  /**
   * 1-indexed line the first shown line (`before[0]`, else the change) sits
   * on — the same in the old and new document, since everything above it is
   * the unchanged prefix.
   */
  startLine: number;
  /** Unchanged lines above the hunk that are not shown. */
  unchangedBefore: number;
  /** Unchanged context lines just above the change. */
  before: string[];
  /** Removed lines shown (the leading ones, capped). */
  removed: string[];
  /** Added lines shown (the leading ones, capped). */
  added: string[];
  /** Unchanged context lines just below the change. */
  after: string[];
  /** Unchanged lines below the hunk that are not shown. */
  unchangedAfter: number;
  /** How many lines were removed — may exceed `removed.length`. */
  removedCount: number;
  /** How many lines were added — may exceed `added.length`. */
  addedCount: number;
  oldLineCount: number;
  newLineCount: number;
  /** Files only: the newline at the very end was added or removed. It is no line of its own, so no count includes it. */
  finalNewline?: 'added' | 'removed';
}

/** Characters kept before the first difference when a long changed line is windowed. */
const WINDOW_LEAD_CHARS = 200;

/**
 * `line` cut to COMPACT_DIFF_MAX_LINE_CHARS. The window starts a little before
 * `focus` — where the line differs from its counterpart — so an edit deep in a
 * long line shows, rather than two identical heads.
 */
function capLine(line: string, focus = 0): string {
  if (line.length <= COMPACT_DIFF_MAX_LINE_CHARS) return line;
  const start = Math.max(0, Math.min(focus - WINDOW_LEAD_CHARS, line.length - COMPACT_DIFF_MAX_LINE_CHARS));
  const end = start + COMPACT_DIFF_MAX_LINE_CHARS;
  const lead = start > 0 ? '…' : '';
  const rest = line.length - end;
  return `${lead}${line.slice(start, end)}${rest > 0 ? `… (${rest} more chars)` : ''}`;
}

/** Index of the first character where `a` and `b` differ. */
function firstDifference(a: string, b: string): number {
  const shorter = Math.min(a.length, b.length);
  let i = 0;
  while (i < shorter && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/**
 * The leading lines of `side` that fit the per-side character budget. A line
 * is windowed around where it first differs from the line in the same position
 * on the other side.
 */
function capSide(side: string[], other: string[]): string[] {
  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < side.length; i++) {
    const raw = side[i];
    const counterpart = other[i];
    const line = capLine(raw, counterpart === undefined ? 0 : firstDifference(raw, counterpart));
    const cost = line.length + (kept.length > 0 ? 1 : 0);
    if (used + cost > COMPACT_DIFF_MAX_SIDE_CHARS) break;
    kept.push(line);
    used += cost;
  }
  return kept;
}

export function computeCompactLineDiff(oldText: string, newText: string): CompactLineDiff {
  return diffLineLists(oldText.split('\n'), newText.split('\n'));
}

/**
 * The diff of a whole FILE. Unlike a page, an empty (or new) file has no lines
 * at all, and the newline that ends its last line is not one more, blank line:
 * `finalNewline` says when only one side has it. Pass '' for a file that did not exist.
 */
export function computeFileDiff(oldText: string, newText: string): CompactLineDiff {
  const diff = diffLineLists(fileLines(oldText), fileLines(newText));
  const [had, has] = [oldText.endsWith('\n'), newText.endsWith('\n')];
  return oldText === '' || newText === '' || had === has ? diff : { ...diff, finalNewline: has ? 'added' : 'removed' };
}

function fileLines(text: string): string[] {
  return text === '' ? [] : (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
}

/** How many lines changed, and nothing about what they say: all that is kept of a change to a secret file. */
export interface LineChangeCounts {
  added: number;
  removed: number;
}

export function countFileChanges(oldText: string, newText: string): LineChangeCounts {
  const [oldLines, newLines] = [fileLines(oldText), fileLines(newText)];
  const unmatched = new Map<string, number>();
  for (const line of oldLines) unmatched.set(line, (unmatched.get(line) ?? 0) + 1);
  let kept = 0;
  for (const line of newLines) {
    const left = unmatched.get(line) ?? 0;
    if (left === 0) continue;
    unmatched.set(line, left - 1);
    kept += 1;
  }
  return { added: newLines.length - kept, removed: oldLines.length - kept };
}

export function isLineChangeCounts(value: unknown): value is LineChangeCounts {
  return value !== null && typeof value === 'object' && isCount((value as LineChangeCounts).added) && isCount((value as LineChangeCounts).removed);
}

function diffLineLists(oldLines: string[], newLines: string[]): CompactLineDiff {
  const m = oldLines.length;
  const n = newLines.length;

  let prefix = 0;
  const shorter = Math.min(m, n);
  while (prefix < shorter && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < shorter - prefix && oldLines[m - 1 - suffix] === newLines[n - 1 - suffix]) suffix++;

  const beforeStart = Math.max(0, prefix - COMPACT_DIFF_CONTEXT_LINES);
  const afterEnd = Math.min(m, m - suffix + COMPACT_DIFF_CONTEXT_LINES);
  const before = oldLines.slice(beforeStart, prefix);
  const after = oldLines.slice(m - suffix, afterEnd);
  const removed = oldLines.slice(prefix, m - suffix);
  const added = newLines.slice(prefix, n - suffix);

  return {
    startLine: beforeStart + 1,
    unchangedBefore: beforeStart,
    before: before.map((line) => capLine(line)),
    removed: capSide(removed, added),
    added: capSide(added, removed),
    after: after.map((line) => capLine(line)),
    unchangedAfter: suffix - after.length,
    removedCount: m - suffix - prefix,
    addedCount: n - suffix - prefix,
    oldLineCount: m,
    newLineCount: n,
  };
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** Whether a stored tool-result field is a CompactLineDiff (renderers read untyped JSON). */
export function isCompactLineDiff(value: unknown): value is CompactLineDiff {
  if (value === null || typeof value !== 'object') return false;
  const diff = value as Record<string, unknown>;
  return (
    isStringArray(diff.before) &&
    isStringArray(diff.removed) &&
    isStringArray(diff.added) &&
    isStringArray(diff.after) &&
    isCount(diff.startLine) &&
    isCount(diff.unchangedBefore) &&
    isCount(diff.unchangedAfter) &&
    isCount(diff.removedCount) &&
    isCount(diff.addedCount) &&
    isCount(diff.oldLineCount) &&
    isCount(diff.newLineCount)
  );
}
