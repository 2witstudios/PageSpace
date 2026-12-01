/**
 * Fold changelog.d/*.md fragments into CHANGELOG.md's [Unreleased] section and
 * delete them. Run it when a release is cut, or whenever [Unreleased] in
 * CHANGELOG.md should catch up with what has merged:
 *
 *   bun run changelog:assemble            # write CHANGELOG.md, delete fragments
 *   bun run changelog:assemble --dry-run  # print the new [Unreleased], change nothing
 *
 * Commit the result as its own PR: CHANGELOG.md plus the deleted fragments.
 * `scripts/check-changelog-fragments.ts` recognises that shape as an assembly.
 *
 * Order: newest fragment first, by the commit that added it (the order PRs
 * used to prepend in); fragments added in the same commit sort by file name.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FRAGMENTS_DIR,
  type Fragment,
  assembleChangelog,
  isFragmentFileName,
  unreleasedSection,
} from './lib/changelog-fragments';

/** When the fragment was added to git; an uncommitted one counts as now. */
const addedAt = (root: string, relPath: string, now: number): number => {
  try {
    const out = execFileSync('git', ['log', '--diff-filter=A', '--format=%ct', '--', relPath], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    const oldestAdd = out.split('\n').filter(Boolean).pop();
    return oldestAdd === undefined ? now : Number(oldestAdd) * 1000;
  } catch {
    return now;
  }
};

const readFragments = (root: string, now: number = Date.now()): Fragment[] => {
  const dir = path.join(root, FRAGMENTS_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter(isFragmentFileName)
    .map((name) => ({
      name,
      content: fs.readFileSync(path.join(dir, name), 'utf8'),
      addedAt: addedAt(root, `${FRAGMENTS_DIR}/${name}`, now),
    }));
};

const run = (root: string, dryRun: boolean): number => {
  const changelogPath = path.join(root, 'CHANGELOG.md');
  const fragments = readFragments(root);
  if (fragments.length === 0) {
    console.log('changelog: no fragments in changelog.d, nothing to do');
    return 0;
  }
  const result = assembleChangelog(fs.readFileSync(changelogPath, 'utf8'), fragments);
  if (dryRun) {
    console.log(unreleasedSection(result.changelog));
    console.log(`\nchangelog (dry run): would add ${result.applied.length}, skip ${result.skipped.length} already present`);
    return 0;
  }
  fs.writeFileSync(changelogPath, result.changelog);
  for (const f of fragments) fs.unlinkSync(path.join(root, FRAGMENTS_DIR, f.name));
  console.log(`changelog: added ${result.applied.join(', ') || 'nothing'}`);
  if (result.skipped.length > 0) console.log(`changelog: already present, deleted only: ${result.skipped.join(', ')}`);
  return 0;
};

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    process.exit(run(root, process.argv.includes('--dry-run')));
  } catch (error) {
    console.error(`changelog: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
