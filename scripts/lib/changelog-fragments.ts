/**
 * Changelog fragments: each PR adds its own `changelog.d/<slug>.md` instead of
 * prepending to `## [Unreleased]` in CHANGELOG.md, so two open PRs never touch
 * the same lines. `scripts/changelog-assemble.ts` folds the fragments into
 * [Unreleased] and deletes them; `scripts/check-changelog-fragments.ts` fails a
 * PR that edits [Unreleased] by hand.
 *
 * Everything here is pure (strings in, strings out) so it can be tested without
 * a git repository. The two CLIs do the I/O.
 */

export const FRAGMENTS_DIR = 'changelog.d';
export const UNRELEASED_HEADING = '## [Unreleased]';

export type Fragment = {
  /** File name inside changelog.d, e.g. `pu-term-local.md`. */
  readonly name: string;
  readonly content: string;
  /** When the fragment was added (ms since epoch). Newer fragments go first. */
  readonly addedAt: number;
};

export type AssembleResult = {
  readonly changelog: string;
  /** Fragments written into [Unreleased], in the order they now appear. */
  readonly applied: readonly string[];
  /** Fragments whose text was already in [Unreleased] (a re-run), left out. */
  readonly skipped: readonly string[];
};

/** Files in changelog.d that are not fragments. */
export const isFragmentFileName = (name: string): boolean =>
  name.endsWith('.md') && name !== 'README.md' && !name.startsWith('.');

/**
 * A fragment's text as it will sit under [Unreleased]: line endings and
 * trailing whitespace normalised, surrounding blank lines dropped, indentation
 * (nested bullets) kept exactly.
 */
export const normalizeFragment = (content: string): string =>
  content
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .join('\n')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '');

/** Problems with a fragment's text, empty when it is fine. */
export const validateFragment = (name: string, content: string): readonly string[] => {
  const text = normalizeFragment(content);
  if (text === '') return [`${name}: fragment is empty`];
  const problems: string[] = [];
  if (!text.startsWith('- ')) {
    problems.push(`${name}: fragment must start with a top-level bullet ("- **Title.** ...")`);
  }
  if (text.split('\n').some((line) => line === '')) {
    problems.push(`${name}: fragment must not contain blank lines (they would split the [Unreleased] list)`);
  }
  if (text.split('\n').some((line) => line.startsWith('#'))) {
    problems.push(`${name}: fragment must not contain headings; it holds bullets only`);
  }
  return problems;
};

type Sections = {
  /** Lines up to and including the [Unreleased] heading. */
  readonly before: readonly string[];
  /** Lines between the [Unreleased] heading and the next `## ` heading. */
  readonly unreleased: readonly string[];
  /** The next `## ` heading onward. */
  readonly after: readonly string[];
};

const splitSections = (changelog: string): Sections => {
  const lines = changelog.replace(/\r\n?/g, '\n').split('\n');
  const start = lines.findIndex((line) => line.trim() === UNRELEASED_HEADING);
  if (start === -1) throw new Error(`CHANGELOG.md has no "${UNRELEASED_HEADING}" heading`);
  const nextOffset = lines.slice(start + 1).findIndex((line) => line.startsWith('## '));
  const end = nextOffset === -1 ? lines.length : start + 1 + nextOffset;
  return {
    before: lines.slice(0, start + 1),
    unreleased: lines.slice(start + 1, end),
    after: lines.slice(end),
  };
};

/** The body of the [Unreleased] section, without its heading. */
export const unreleasedSection = (changelog: string): string => splitSections(changelog).unreleased.join('\n');

const byNewestThenName = (a: Fragment, b: Fragment): number =>
  b.addedAt - a.addedAt || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

const containsBlock = (haystack: readonly string[], block: readonly string[]): boolean =>
  haystack.some((_, i) => block.every((line, j) => haystack[i + j] === line));

/**
 * Write fragments to the top of [Unreleased], newest first (the order PRs used
 * to prepend in). A fragment whose text is already there is skipped, so running
 * this twice over the same fragments changes nothing the second time.
 */
export const assembleChangelog = (changelog: string, fragments: readonly Fragment[]): AssembleResult => {
  const problems = fragments.flatMap((f) => validateFragment(f.name, f.content));
  if (problems.length > 0) throw new Error(`invalid changelog fragments:\n${problems.join('\n')}`);

  const { before, unreleased, after } = splitSections(changelog);
  const ordered = [...fragments].sort(byNewestThenName);

  const applied: string[] = [];
  const skipped: string[] = [];
  const newLines: string[] = [];
  for (const fragment of ordered) {
    const block = normalizeFragment(fragment.content).split('\n');
    if (containsBlock(unreleased, block) || containsBlock(newLines, block)) {
      skipped.push(fragment.name);
    } else {
      applied.push(fragment.name);
      newLines.push(...block);
    }
  }
  if (applied.length === 0) return { changelog, applied, skipped };

  const firstContent = unreleased.findIndex((line) => line.trim() !== '');
  const existing = firstContent === -1 ? [] : unreleased.slice(firstContent);
  const body = existing.length === 0 ? [...newLines, ''] : [...newLines, ...existing];
  const lines = [...before, '', ...body, ...after];
  return { changelog: lines.join('\n'), applied, skipped };
};

const countLines = (lines: readonly string[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const line of lines) {
    if (line.trim() === '') continue;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
};

/** Lines in `a` beyond what `b` has, as a multiset. */
const surplus = (a: Map<string, number>, b: Map<string, number>): Map<string, number> => {
  const out = new Map<string, number>();
  for (const [line, n] of a) {
    const extra = n - (b.get(line) ?? 0);
    if (extra > 0) out.set(line, extra);
  }
  return out;
};

const linesOf = (counts: Map<string, number>): string[] =>
  [...counts].flatMap(([line, n]) => Array.from({ length: n }, () => line));

export type UnreleasedEditCheck = {
  readonly ok: boolean;
  readonly problems: readonly string[];
};

const preview = (line: string): string => (line.length > 100 ? `${line.slice(0, 100)}…` : line);

/**
 * Whether a PR's change to CHANGELOG.md's [Unreleased] is one it may make.
 *
 * Allowed: no change; an assembly (every line added to [Unreleased] comes from
 * a fragment the PR deletes); a release cut (every line leaving [Unreleased]
 * lands under a version heading in the same file). Anything else is a direct
 * edit and belongs in a fragment.
 */
export const checkUnreleasedEdit = (input: {
  readonly base: string;
  readonly head: string;
  readonly deletedFragments: readonly string[];
}): UnreleasedEditCheck => {
  const base = splitSections(input.base);
  const head = splitSections(input.head);

  const baseIn = countLines(base.unreleased);
  const headIn = countLines(head.unreleased);
  const added = surplus(headIn, baseIn);
  const removed = surplus(baseIn, headIn);

  const fromFragments = countLines(input.deletedFragments.flatMap((f) => normalizeFragment(f).split('\n')));
  const unexplainedAdds = linesOf(surplus(added, fromFragments));

  const movedOut = surplus(
    countLines([...head.before, ...head.after]),
    countLines([...base.before, ...base.after]),
  );
  const unexplainedRemovals = linesOf(surplus(removed, movedOut));

  const problems = [
    ...unexplainedAdds.map((line) => `added to [Unreleased] directly: ${preview(line)}`),
    ...unexplainedRemovals.map((line) => `changed or removed in [Unreleased]: ${preview(line)}`),
  ];
  return { ok: problems.length === 0, problems };
};
