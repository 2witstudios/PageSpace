/**
 * CI gate for changelog fragments (see changelog.d/README.md).
 *
 *   bun scripts/check-changelog-fragments.ts [--base <ref>]
 *
 * Compares the working tree with <ref> (default HEAD^1: on a pull_request
 * checkout HEAD is the merge commit, so HEAD^1 is the base branch tip and the
 * diff is exactly the PR's change). Fails when:
 *  - a fragment in changelog.d is malformed, or
 *  - CHANGELOG.md's [Unreleased] was edited directly. An assembly (lines that
 *    come from fragments the PR deletes) and a release cut (lines moved under a
 *    version heading) pass.
 *
 * To correct an entry that is already in CHANGELOG.md, add the
 * `changelog-direct-edit` label to the PR; the workflow skips this check then.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FRAGMENTS_DIR,
  checkUnreleasedEdit,
  isFragmentFileName,
  validateFragment,
} from './lib/changelog-fragments';

const git = (root: string, args: readonly string[]): string =>
  execFileSync('git', [...args], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

const run = (root: string, base: string): number => {
  const problems: string[] = [];

  const dir = path.join(root, FRAGMENTS_DIR);
  const present = fs.existsSync(dir) ? fs.readdirSync(dir).filter(isFragmentFileName) : [];
  for (const name of present) {
    problems.push(...validateFragment(name, fs.readFileSync(path.join(dir, name), 'utf8')));
  }

  const deleted = git(root, ['diff', '--diff-filter=D', '--name-only', base, '--', FRAGMENTS_DIR])
    .split('\n')
    .filter((p) => p !== '' && isFragmentFileName(path.basename(p)));
  const deletedFragments = deleted.map((p) => git(root, ['show', `${base}:${p}`]));

  const check = checkUnreleasedEdit({
    base: git(root, ['show', `${base}:CHANGELOG.md`]),
    head: fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'),
    deletedFragments,
  });
  problems.push(...check.problems);

  if (problems.length === 0) {
    console.log('changelog-fragments: OK');
    return 0;
  }
  for (const p of problems) console.error(`FAIL: ${p}`);
  console.error(
    [
      '',
      `Put user-facing notes in a fragment instead of CHANGELOG.md: ${FRAGMENTS_DIR}/<your-branch-name>.md,`,
      'holding your bullet(s) exactly as they would appear under [Unreleased]. See changelog.d/README.md.',
      'Correcting an entry already in CHANGELOG.md? Add the `changelog-direct-edit` label to the PR.',
    ].join('\n'),
  );
  return 1;
};

const parseBase = (argv: readonly string[]): string => {
  const i = argv.indexOf('--base');
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : 'HEAD^1';
};

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    process.exit(run(root, parseBase(process.argv.slice(2))));
  } catch (error) {
    console.error(`changelog-fragments: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
