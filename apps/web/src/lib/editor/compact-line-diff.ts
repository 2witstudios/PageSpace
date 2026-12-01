/**
 * A compact, capped line diff of one edit: what a page-write tool result
 * stores instead of the full before/after document (CHAT-5).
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
  /** 1-indexed line of the OLD document the first shown line (`before[0]`, else the change) sits on. */
  oldStart: number;
  /** The same position in the NEW document. */
  newStart: number;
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
}

function capLine(line: string): string {
  if (line.length <= COMPACT_DIFF_MAX_LINE_CHARS) return line;
  return `${line.slice(0, COMPACT_DIFF_MAX_LINE_CHARS)}… (${line.length - COMPACT_DIFF_MAX_LINE_CHARS} more chars)`;
}

/** The leading lines of `side` that fit the per-side character budget. */
function capSide(side: string[]): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const raw of side) {
    const line = capLine(raw);
    const cost = line.length + (kept.length > 0 ? 1 : 0);
    if (used + cost > COMPACT_DIFF_MAX_SIDE_CHARS) break;
    kept.push(line);
    used += cost;
  }
  return kept;
}

export function computeCompactLineDiff(oldText: string, newText: string): CompactLineDiff {
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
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

  return {
    oldStart: beforeStart + 1,
    newStart: beforeStart + 1,
    unchangedBefore: beforeStart,
    before: before.map(capLine),
    removed: capSide(oldLines.slice(prefix, m - suffix)),
    added: capSide(newLines.slice(prefix, n - suffix)),
    after: after.map(capLine),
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
    isCount(diff.oldStart) &&
    isCount(diff.newStart) &&
    isCount(diff.unchangedBefore) &&
    isCount(diff.unchangedAfter) &&
    isCount(diff.removedCount) &&
    isCount(diff.addedCount) &&
    isCount(diff.oldLineCount) &&
    isCount(diff.newLineCount)
  );
}
