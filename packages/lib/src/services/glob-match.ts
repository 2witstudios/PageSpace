/**
 * The path patterns of a page search: `*` is any run of characters, `?` is one, everything else is itself, and case
 * does not count. Neither `*` nor `?` matches a line break; both match `/`. The pattern covers the whole text.
 */

import { PatternSearchError } from './pattern-search-error';

export const MAX_GLOB_PATTERN_LENGTH = 500;

/** For all the titles and paths of one search. Shorter than a query's limit: the matching runs in the app itself. */
const TIME_LIMIT_MS = 1_000;
/** Steps between two looks at the clock: well under a millisecond of work. */
const STEPS_PER_CHECK = 10_000;

export class PathSearchTimeoutError extends PatternSearchError {
  constructor() {
    super('Path search timed out. Try a simpler pattern.', [
      'Use a shorter pattern, or one with fewer *',
      'Search the text of the pages instead of their paths',
    ]);
  }
}

const isLineBreak = (char: string) => char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029';

/** Compares as a case-insensitive RegExp does: one code unit at a time, and never a non-ASCII letter as an ASCII one. */
function fold(char: string): string {
  const upper = char.toUpperCase();
  if (upper.length !== 1) return char;
  return char.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128 ? char : upper;
}

/**
 * A matcher for `pattern`. On a mismatch only the last `*` takes one more character, never an earlier one, so the work
 * is at most the length of the text times the length of the pattern.
 *
 * Make one per search: its time limit starts here and covers every text it is given. Past it, the matcher throws
 * PathSearchTimeoutError.
 */
export function globMatcher(pattern: string, timeLimitMs = TIME_LIMIT_MS): (text: string) => boolean {
  const end = performance.now() + timeLimitMs;
  let steps = 0;
  const wanted = Array.from({ length: pattern.length }, (_, index) => fold(pattern[index]));

  return (text) => {
    let at = 0;
    let next = 0;
    let star = -1;
    let starEnd = 0;

    while (at < text.length) {
      steps += 1;
      if (steps % STEPS_PER_CHECK === 0 && performance.now() > end) throw new PathSearchTimeoutError();
      if (wanted[next] === '*') {
        star = next;
        starEnd = at;
        next += 1;
      } else if (next < wanted.length && (wanted[next] === '?' ? !isLineBreak(text[at]) : wanted[next] === fold(text[at]))) {
        at += 1;
        next += 1;
      } else if (star !== -1 && !isLineBreak(text[starEnd])) {
        starEnd += 1;
        at = starEnd;
        next = star + 1;
      } else {
        return false;
      }
    }

    while (wanted[next] === '*') next += 1;
    return next === wanted.length;
  };
}
