/**
 * Materialize a git ref as a runnable tree for the replay worker — without a
 * git worktree (AGENTS.md §0.1): `git archive` exports the ref's files into a
 * cache directory keyed by commit, and its `node_modules` are symlinked to
 * this checkout's installed packages.
 *
 * Two rules keep the ref honest:
 *   - The harness files (the replay surface, executor, turn runner, worker)
 *     are OVERLAID from this checkout only where the ref does not have them.
 *     A ref that has its own replay surface (because it changed what reaches
 *     the model, per the surface's contract) is measured with that one.
 *   - Workspace links (`node_modules/@pagespace/lib -> ../../packages/lib`)
 *     are recreated RELATIVE, so they resolve to the REF's packages, not this
 *     checkout's. Every other dependency is shared (absolute link), which is
 *     correct as long as the ref's lockfile matches; a ref that adds a
 *     dependency fails loudly at import.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** What a replay worker needs from a ref. */
export const EXPORT_PATHS = ['package.json', 'tsconfig.json', 'apps/web', 'packages', 'types'] as const;

/** Harness files, relative to the repo root, overlaid when the ref lacks them. */
export const HARNESS_FILES = [
  'apps/web/src/lib/ai/evals/replay-surface.ts',
  'apps/web/src/lib/ai/evals/hermetic-executor.ts',
  'apps/web/ai-evals/harness/replay-turn.ts',
  'apps/web/ai-evals/harness/replay-conversation.ts',
  'apps/web/ai-evals/harness/real-sandbox.ts',
  'apps/web/ai-evals/callable-tools/sandbox.ts',
  'apps/web/ai-evals/harness/replay-model.ts',
  'apps/web/ai-evals/harness/worker.ts',
  'apps/web/ai-evals/harness/tsconfig.json',
] as const;

export interface LinkAction {
  /** Path inside the materialized tree. */
  at: string;
  kind: 'relative' | 'absolute';
  target: string;
}

/**
 * Pure: how to mirror one node_modules entry. A symlink keeps its relative
 * target (so workspace packages resolve inside the ref); anything else links
 * absolutely to the installed copy.
 */
export function planLink(entry: { at: string; source: string; symlinkTarget: string | null }): LinkAction {
  if (entry.symlinkTarget !== null && !entry.symlinkTarget.startsWith('/')) {
    return { at: entry.at, kind: 'relative', target: entry.symlinkTarget };
  }
  return { at: entry.at, kind: 'absolute', target: entry.symlinkTarget ?? entry.source };
}

function git(repoRoot: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1024 * 1024 * 64 }).trim();
}

export function resolveCommit(repoRoot: string, ref: string): string {
  return git(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`]);
}

function nodeModulesDirs(repoRoot: string): string[] {
  const dirs = ['node_modules', 'apps/web/node_modules'];
  for (const pkg of readdirSync(join(repoRoot, 'packages'))) dirs.push(`packages/${pkg}/node_modules`);
  return dirs.filter((d) => existsSync(join(repoRoot, d)));
}

function mirrorNodeModules(repoRoot: string, tree: string, dir: string): void {
  const sourceDir = join(repoRoot, dir);
  const targetDir = join(tree, dir);
  mkdirSync(targetDir, { recursive: true });
  const mirrorEntries = (src: string, dst: string, depth: number) => {
    for (const name of readdirSync(src)) {
      const source = join(src, name);
      const at = join(dst, name);
      if (existsSync(at) || isLink(at)) continue;
      const stat = lstatSync(source);
      // Scope directories (@pagespace, @ai-sdk, ...) are mirrored one level
      // down so a workspace link inside a scope stays relative.
      if (depth === 0 && name.startsWith('@') && stat.isDirectory() && !stat.isSymbolicLink()) {
        mkdirSync(at, { recursive: true });
        mirrorEntries(source, at, 1);
        continue;
      }
      const action = planLink({ at, source, symlinkTarget: stat.isSymbolicLink() ? readlinkSync(source) : null });
      symlinkSync(action.target, action.at);
    }
  };
  mirrorEntries(sourceDir, targetDir, 0);
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

export interface MaterializedRef {
  ref: string;
  commit: string;
  dir: string;
  /** Harness files that came from this checkout because the ref predates them. */
  overlaid: string[];
}

/**
 * Copy this checkout's harness into a tree wherever the ref lacks a harness
 * file, or holds one only because an earlier run overlaid it (a `.overlay`
 * marker): overlaid files are this checkout's harness, not the ref's code, so a
 * cached tree never runs a stale or missing worker. A ref's own copy is kept.
 */
export function overlayHarness(repoRoot: string, dir: string, files: readonly string[] = HARNESS_FILES): string[] {
  const overlaid: string[] = [];
  for (const file of files) {
    const at = join(dir, file);
    if (existsSync(at) && !existsSync(`${at}.overlay`)) continue;
    mkdirSync(dirname(at), { recursive: true });
    cpSync(join(repoRoot, file), at);
    writeFileSync(`${at}.overlay`, '');
    overlaid.push(file);
  }
  return overlaid;
}

export function materializeRef(repoRoot: string, ref: string, cacheDir: string): MaterializedRef {
  const commit = resolveCommit(repoRoot, ref);
  const dir = join(cacheDir, commit);
  const marker = join(dir, '.eval-harness-ready.json');
  if (existsSync(marker)) {
    return { ref, commit, dir, overlaid: overlayHarness(repoRoot, dir) };
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const present = EXPORT_PATHS.filter((p) => {
    try {
      git(repoRoot, ['cat-file', '-e', `${commit}:${p}`]);
      return true;
    } catch {
      return false;
    }
  });
  execFileSync('bash', ['-c', `git archive ${commit} -- ${present.join(' ')} | tar -x -C "${dir}"`], { cwd: repoRoot, stdio: 'inherit' });

  const overlaid = overlayHarness(repoRoot, dir);
  for (const nm of nodeModulesDirs(repoRoot)) mirrorNodeModules(repoRoot, dir, nm);
  writeFileSync(marker, JSON.stringify({ ref, commit, overlaid }, null, 2));
  return { ref, commit, dir, overlaid };
}
