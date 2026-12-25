import { describe, expect, it } from 'vitest';
import { BackReferenceError, toPostgresPattern } from '../page-pattern-search';

const raw = String.raw;

describe('toPostgresPattern', () => {
  it.each([
    ['plain text', 'plain text'],
    [raw`v1\.2 \(beta\) \$5 \[x\] a\-b \/ \_`, raw`v1\.2 \(beta\) \$5 \[x\] a\-b \/ \_`],
    [raw`\d+\s\w\D\S\W\n\t`, raw`\d+\s\w\D\S\W\n\t`],
    [raw`C:\\temp\\b`, raw`C:\\temp\\b`],
    [raw`\bplan\B`, raw`\yplan\Y`],
    [raw`[\b\]]\b[^\[]\b`, raw`[\b\]]\y[^\[]\y`],
    [raw`\k[\1]`, raw`\\k[\\1]`],
    [raw`\\1`, raw`\\1`],
    [raw`\q\é`, raw`\\q\\é`],
    ['end\\', 'end\\\\'],
  ])('%s', (typed, sent) => {
    expect(toPostgresPattern(typed)).toBe(sent);
  });

  it.each([raw`(a)\1`, raw`(\w+) \9`, raw`(?<word>\w+) \k<word>`, raw`[x](a)\\\1`])('refuses the back-reference in %s', (typed) => {
    expect(() => toPostgresPattern(typed)).toThrow(BackReferenceError);
  });
});
