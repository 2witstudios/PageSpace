import { describe, expect, it } from 'vitest';
import {
  type Fragment,
  assembleChangelog,
  checkUnreleasedEdit,
  isFragmentFileName,
  normalizeFragment,
  unreleasedSection,
  validateFragment,
} from '../lib/changelog-fragments';

const changelog = (unreleased: string): string =>
  [
    '# Changelog',
    '',
    'Intro.',
    '',
    '## [Unreleased]',
    '',
    unreleased,
    '## [1.0.0] — 2026-01-01',
    '',
    '- Old release note.',
    '',
  ].join('\n');

const BASE = changelog('- **Existing.** Already here.\n  - Existing detail.\n');

const frag = (name: string, content: string, addedAt: number): Fragment => ({ name, content, addedAt });

describe('assembleChangelog', () => {
  it('puts fragments above existing entries, newest first', () => {
    const { changelog: out, applied } = assembleChangelog(BASE, [
      frag('old.md', '- **Older.** First merged.\n', 1000),
      frag('new.md', '- **Newer.** Merged later.\n', 2000),
    ]);
    expect(applied).toEqual(['new.md', 'old.md']);
    expect(unreleasedSection(out)).toBe(
      [
        '',
        '- **Newer.** Merged later.',
        '- **Older.** First merged.',
        '- **Existing.** Already here.',
        '  - Existing detail.',
        '',
      ].join('\n'),
    );
    // Nothing outside [Unreleased] moves.
    expect(out.startsWith('# Changelog\n\nIntro.\n\n## [Unreleased]\n\n')).toBe(true);
    expect(out.endsWith('## [1.0.0] — 2026-01-01\n\n- Old release note.\n')).toBe(true);
  });

  it('orders fragments added at the same time by file name', () => {
    const { applied } = assembleChangelog(BASE, [
      frag('b.md', '- B.', 5),
      frag('a.md', '- A.', 5),
      frag('c.md', '- C.', 5),
    ]);
    expect(applied).toEqual(['a.md', 'b.md', 'c.md']);
  });

  it('keeps nested bullets and their indentation exactly', () => {
    const content = '- **Feature.** Summary.\n  - Detail one.\n    - Deeper detail.\n  - Detail two.\n';
    const { changelog: out } = assembleChangelog(BASE, [frag('f.md', content, 1)]);
    expect(unreleasedSection(out)).toContain(
      '- **Feature.** Summary.\n  - Detail one.\n    - Deeper detail.\n  - Detail two.\n- **Existing.**',
    );
  });

  it('changes nothing when there are no fragments', () => {
    const result = assembleChangelog(BASE, []);
    expect(result.changelog).toBe(BASE);
    expect(result.applied).toEqual([]);
  });

  it('is idempotent: assembling the same fragments again changes nothing', () => {
    const fragments = [frag('a.md', '- A.\n  - a detail', 2), frag('b.md', '- B.', 1)];
    const once = assembleChangelog(BASE, fragments);
    const twice = assembleChangelog(once.changelog, fragments);
    expect(twice.changelog).toBe(once.changelog);
    expect(twice.applied).toEqual([]);
    expect(twice.skipped).toEqual(['a.md', 'b.md']);
  });

  it('fills an empty [Unreleased] and keeps a blank line before the next heading', () => {
    const empty = changelog('');
    const { changelog: out } = assembleChangelog(empty, [frag('a.md', '- A.', 1)]);
    expect(out).toContain('## [Unreleased]\n\n- A.\n\n## [1.0.0]');
  });

  it('normalises CRLF and trailing whitespace', () => {
    const { changelog: out } = assembleChangelog(BASE, [frag('a.md', '\r\n- A.  \r\n  - nested\t\r\n\r\n', 1)]);
    expect(unreleasedSection(out)).toContain('\n- A.\n  - nested\n- **Existing.**');
  });

  it('refuses malformed fragments and names them', () => {
    expect(() => assembleChangelog(BASE, [frag('bad.md', 'Not a bullet', 1)])).toThrow(/bad\.md/);
  });

  it('refuses a changelog without [Unreleased]', () => {
    expect(() => assembleChangelog('# Changelog\n', [frag('a.md', '- A.', 1)])).toThrow(/Unreleased/);
  });
});

describe('validateFragment', () => {
  it('accepts a bullet with nested bullets', () => {
    expect(validateFragment('a.md', '- A.\n  - b\n')).toEqual([]);
  });
  it('rejects empty, non-bullet, blank-line and heading fragments', () => {
    expect(validateFragment('a.md', '  \n')).toHaveLength(1);
    expect(validateFragment('a.md', 'text')).toHaveLength(1);
    expect(validateFragment('a.md', '- A.\n\n- B.')).toHaveLength(1);
    expect(validateFragment('a.md', '- A.\n### Added')).toHaveLength(1);
  });
});

describe('isFragmentFileName', () => {
  it('takes markdown files except the README and dotfiles', () => {
    expect(isFragmentFileName('pu-term-local.md')).toBe(true);
    expect(isFragmentFileName('README.md')).toBe(false);
    expect(isFragmentFileName('.gitkeep')).toBe(false);
    expect(isFragmentFileName('notes.txt')).toBe(false);
  });
});

describe('normalizeFragment', () => {
  it('drops surrounding blank lines only', () => {
    expect(normalizeFragment('\n\n- A.\n  - b\n\n')).toBe('- A.\n  - b');
  });
});

describe('checkUnreleasedEdit', () => {
  it('passes a PR that does not touch [Unreleased]', () => {
    const head = BASE.replace('- Old release note.', '- Old release note, reworded.');
    expect(checkUnreleasedEdit({ base: BASE, head, deletedFragments: [] }).ok).toBe(true);
  });

  it('fails a PR that adds an entry to [Unreleased] directly', () => {
    const head = BASE.replace('- **Existing.**', '- **Mine.** Direct.\n- **Existing.**');
    const result = checkUnreleasedEdit({ base: BASE, head, deletedFragments: [] });
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('**Mine.**');
  });

  it('fails a PR that rewrites an existing [Unreleased] entry', () => {
    const head = BASE.replace('Already here.', 'Reworded.');
    expect(checkUnreleasedEdit({ base: BASE, head, deletedFragments: [] }).ok).toBe(false);
  });

  it('passes an assembly: added lines come from the fragments it deletes', () => {
    const fragments = ['- **A.** one\n  - nested\n', '- **B.** two\n'];
    const head = assembleChangelog(
      BASE,
      fragments.map((content, i) => frag(`${i}.md`, content, i)),
    ).changelog;
    expect(checkUnreleasedEdit({ base: BASE, head, deletedFragments: fragments }).ok).toBe(true);
  });

  it('fails an assembly that also slips in a hand-written line', () => {
    const head = assembleChangelog(BASE, [frag('a.md', '- **A.**', 1)]).changelog.replace(
      '- **A.**',
      '- **A.**\n- **Sneaky.**',
    );
    expect(checkUnreleasedEdit({ base: BASE, head, deletedFragments: ['- **A.**'] }).ok).toBe(false);
  });

  it('passes a release cut that moves [Unreleased] under a version heading', () => {
    const head = BASE.replace(
      '## [Unreleased]\n\n',
      '## [Unreleased]\n\n## [1.1.0] — 2026-12-01\n\n',
    );
    expect(unreleasedSection(head)).toBe('');
    expect(checkUnreleasedEdit({ base: BASE, head, deletedFragments: [] }).ok).toBe(true);
  });

  it('fails when an [Unreleased] entry is deleted outright', () => {
    const head = BASE.replace('- **Existing.** Already here.\n  - Existing detail.\n', '');
    expect(checkUnreleasedEdit({ base: BASE, head, deletedFragments: [] }).ok).toBe(false);
  });
});
