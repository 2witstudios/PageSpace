import { describe, expect, it } from 'vitest';
import { credentialActor } from '../../permissions/access-actor';
import { globSearchPages } from '../drive-search-service';
import { PathSearchTimeoutError, globMatcher } from '../glob-match';

/** The same rules written as a RegExp: the reference the matcher is compared with, on short texts only. */
const reference = (glob: string) => new RegExp(
  `^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');

const PATTERNS = [
  '', '*', '**', '?', '??', '*?', 'README', 'readme*', '*.md', '**/*.md', '**/README*', 'docs/**/*.md', 'docs/*', '*/meeting-notes/*',
  'meeting-?', 'a.b', 'a+b', '(draft)*', '[x]', '{a,b}', '^a$', 'a|b', 'back\\slash', '\\*', '$*', '*a*b*', 'É*', 'straße', 'STRASSE', 'ſ', 'K', 'k', 'σ', 'ς',
  'µ', 'İ', 'i', 'ı', '🦊', '?🦊', '??', 'line\nbreak', 'line*break', 'line?break', '*\n*', '*k\n*', ' * ', 'e\u0301*',
];
const TEXTS = [
  '', 'README', 'readme', 'readme.MD', 'docs/readme.md', 'docs/a/b/readme.md', 'docs/', 'team/meeting-notes/monday', 'meeting-1', 'meeting-12',
  'a.b', 'axb', 'a+b', 'aab', '(draft) plan', '[x]', 'x', '{a,b}', '^a$', 'a', 'a|b', 'b', 'back\\slash', '\\', '\\*', '\\a', '$5', 'xaybz', 'éclair', 'Éclair',
  'straße', 'STRASSE', 'strasse', 'ſ', 's', 'S', 'K', '\u212a', 'k', 'σ', 'ς', 'Σ', 'µ', 'μ', 'İ', 'i', 'I', 'ı', '🦊', 'a🦊', 'line\nbreak', 'line break',
  'line\rbreak', 'line\u2028break', '\n', 'k\n', 'a\nb', ' a ', 'e\u0301t', '..', '?', '*',
];

describe('globMatcher', () => {
  it('gives the reference answer for every pattern and text in the table', () => {
    for (const pattern of PATTERNS) {
      const matches = globMatcher(pattern);
      const expected = reference(pattern);
      expect(TEXTS.filter(matches), JSON.stringify(pattern)).toEqual(TEXTS.filter((text) => expected.test(text)));
    }
  });

  it('gives the reference answer for every short pattern and text over a few characters', () => {
    const upTo = (alphabet: string[], length: number): string[] => (length === 0
      ? ['']
      : ['', ...upTo(alphabet, length - 1).flatMap((rest) => alphabet.map((char) => char + rest))]);
    const texts = [...new Set(upTo(['a', 'B', '\n'], 5))];
    const differences: string[] = [];
    for (const pattern of new Set(upTo(['a', 'b', '*', '?', '\n'], 5))) {
      const matches = globMatcher(pattern);
      const expected = reference(pattern);
      for (const text of texts) if (matches(text) !== expected.test(text)) differences.push(JSON.stringify([pattern, text]));
    }

    expect(differences).toEqual([]);
  });

  it('answers a pattern of many stars on a long title at once', () => {
    const title = 'a'.repeat(20_000);

    expect(globMatcher(`${'*a'.repeat(200)}b`)(title)).toBe(false);
    expect(globMatcher(`${'*a'.repeat(200)}*`)(title)).toBe(true);
  }, 2_000);
});

describe('the time limit of a search', () => {
  const pattern = `*${'a'.repeat(498)}b`;

  it('ends the work on one very long title', () => {
    expect(() => globMatcher(pattern, 20)('a'.repeat(2_000_000))).toThrow(PathSearchTimeoutError);
  });

  it('covers all the titles of the search together', () => {
    const matches = globMatcher(pattern, 200);
    const title = 'a'.repeat(1_000);

    expect(matches(title)).toBe(false);
    expect(() => { for (let i = 0; i < 1_000_000; i += 1) matches(title); }).toThrow(PathSearchTimeoutError);
  });
});

describe('globSearchPages', () => {
  it('answers a pattern over 500 characters with the limit', async () => {
    const answer = await globSearchPages('drive-1', credentialActor('user-1', null), 'a'.repeat(501), null);

    expect(answer).toMatchObject({ results: [], totalResults: 0, summary: 'Pattern too long (max 500 characters)' });
  });
});
