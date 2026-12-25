// Runs this app's two vitest suites, classic (vitest.config.ts) and Imago (vitest.imago.config.ts),
// with the same arguments, and fails if either does. `a && b` in package.json would give trailing
// arguments to the second suite only and skip it when the first fails.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const IMAGO_CONFIG = ['--config', 'vitest.imago.config.ts'];
const isPath = (arg) => arg.startsWith('src/');
const isImagoPath = (arg) => arg.startsWith('src/imago/') || arg.startsWith('src/app/(imago)/');

/**
 * The vitest argument lists to run, in order. Classic goes first: its coverage run empties
 * ./coverage, and Imago's report is written to ./coverage/imago.
 * @param {string[]} args
 * @returns {string[][]}
 */
export function planRuns(args) {
  const given = args.filter((arg) => arg !== '--');
  const paths = given.filter(isPath);
  // A bare name may match in one suite only, which must not fail the other.
  const tolerant = paths.length === 0 && given.some((arg) => !arg.startsWith('-')) ? ['--passWithNoTests'] : [];
  const runs = [];
  if (paths.length === 0 || paths.some((path) => !isImagoPath(path))) {
    runs.push(['run', ...given.filter((arg) => !isImagoPath(arg)), ...tolerant]);
  }
  if (paths.length === 0 || paths.some(isImagoPath)) {
    const own = given
      .filter((arg) => !isPath(arg) || isImagoPath(arg))
      .map((arg) => (arg.startsWith('--outputFile') ? arg.replace(/vitest-(?=[^/]*$)/, 'vitest-imago-') : arg))
      // A sharded run's blobs: `--mergeReports` reads a whole directory, so each suite has its own.
      .map((arg) => arg.replace('vitest-blobs/classic', 'vitest-blobs/imago'));
    runs.push(['run', ...IMAGO_CONFIG, ...own, ...tolerant]);
  }
  return runs;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const codes = planRuns(process.argv.slice(2)).map(
    (run) => {
      const { status, error } = spawnSync('vitest', run, { stdio: 'inherit' });
      if (error) console.error(`Could not start vitest (use \`bun run test\`): ${error.message}`);
      return status ?? 1;
    },
  );
  process.exit(codes.find((code) => code !== 0) ?? 0);
}
