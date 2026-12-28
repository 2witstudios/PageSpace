/**
 * Machine filesystem browse + mutate primitives (pure, DI'd).
 *
 * The human-facing Machine page's Files tab drives these against a Machine's
 * WORKING TREE — the live files on a Sprite's persistent filesystem, e.g. a
 * branch-terminal's checkout at `/workspace/repo`:
 *
 *   listMachineDirectory — one directory's immediate children ({ name, type }).
 *   readMachineFile      — one file's bytes.
 *   createMachineDirectory — mkdir a new directory.
 *   writeMachineFile     — create or overwrite a file's bytes.
 *   moveMachinePath      — rename/move a path (no-clobber).
 *   copyMachinePath      — copy a path (no-clobber).
 *   deleteMachinePath    — remove a path, recursively, idempotently.
 *
 * All seven take a `SandboxHandle` (./sandbox-host.ts) as an INJECTED
 * dependency rather than constructing a Sprite host themselves, mirroring the
 * DI shape of `runGitInSandbox` (./git-tool-runners.ts). That keeps them
 * unit-testable against a fake handle with zero real Sprite calls, per the
 * repo's pure-functions-plus-DI build mandate.
 *
 * PATH CONTRACT: every `path`/`fromPath`/`toPath` argument here MUST already be
 * an absolute, pre-confined path — confinement (resolving `..`/symlink escapes
 * against the caller's scope root) is the calling ROUTE's job, done EXACTLY
 * ONCE before it reaches this module (PR #2039 TOCTOU lesson: never re-derive
 * or re-validate a path down here from a name/fragment).
 *
 * SCOPE BOUNDARY: this operates on the working tree ONLY — it is
 * filesystem-level and takes no git ref. A diff tab's "before" content needs
 * git-object reads, a separate git-ref-aware service that depends on this one;
 * do NOT add a ref parameter here.
 *
 * This runs commands through `SandboxHandle.exec`/`readFile`/`writeFiles`,
 * deliberately NOT through the AI-agent tool-runner orchestration (billing
 * holds, injection screening, LLM-facing denial vocabulary) — that layer is
 * shaped for an agent, not a browsing UI.
 */

import { SANDBOX_TIMEOUT_MS } from './execution-policy';
import { SandboxCommandTimeoutError } from './sandbox-client/operation-errors';
import type { SandboxHandle } from './sandbox-host';
import type { SandboxRunResult } from './sandbox-client/types';

export interface MachineDirectoryEntry {
  name: string;
  /** A symlink, socket, or any non-directory node is reported as 'file'. */
  type: 'file' | 'directory';
}

export type ListMachineDirectoryResult =
  | { ok: true; entries: MachineDirectoryEntry[] }
  | { ok: false; reason: 'not_found' | 'timed_out' | 'exec_failed'; detail?: string };

export type ReadMachineFileResult =
  | { ok: true; content: Buffer }
  | { ok: false; reason: 'not_found' };

/** `timed_out`: cut at the time limit, so it may be half done: part of a tree copied, moved or deleted. */
export type MutateMachinePathResult =
  | { ok: true }
  | { ok: false; reason: 'not_found' | 'already_exists' | 'timed_out' | 'exec_failed'; detail?: string };

/**
 * Every command here runs under this limit. It must stay below `ACTIVITY_UNASKED_MS`: the machine's time is recorded
 * for that long after credits were last asked for, and nothing asks again while one of these runs.
 */
const FILE_COMMAND_TIMEOUT_MS = SANDBOX_TIMEOUT_MS;

function run(handle: SandboxHandle, cmd: string, args: string[]): Promise<SandboxRunResult> {
  return handle.exec({ cmd, args, timeoutMs: FILE_COMMAND_TIMEOUT_MS });
}

/** `work`'s answer, or `timed_out` when one of its commands was cut at the limit. */
async function orTimedOut<T>(work: () => Promise<T>): Promise<T | { ok: false; reason: 'timed_out' }> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof SandboxCommandTimeoutError) return { ok: false, reason: 'timed_out' };
    throw error;
  }
}

/**
 * List a directory's immediate children on a Machine.
 *
 * Uses `ls -Ap` (one name per line; a trailing `/` marks a directory) rather
 * than parsing `ls -la`'s locale-dependent long format: `-A` drops `.`/`..` but
 * keeps dotfiles, `-p` is the POSIX "append `/` to directories" indicator, and
 * one-name-per-line survives spaces in filenames. `--` stops a path that begins
 * with `-` being read as a flag; `path` is an argv element, never shell-parsed.
 */
export async function listMachineDirectory({
  handle,
  path,
}: {
  handle: SandboxHandle;
  path: string;
}): Promise<ListMachineDirectoryResult> {
  return orTimedOut<ListMachineDirectoryResult>(async () => {
    const ran = await run(handle, 'ls', ['-Ap', '--', path]);
    if (ran.exitCode !== 0) {
      const reason = /no such file or directory/i.test(ran.stderr) ? 'not_found' : 'exec_failed';
      return { ok: false, reason, detail: ran.stderr.trim() || undefined };
    }

    const entries: MachineDirectoryEntry[] = ran.stdout
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) =>
        line.endsWith('/')
          ? { name: line.slice(0, -1), type: 'directory' }
          : { name: line, type: 'file' },
      );
    return { ok: true, entries };
  });
}

/**
 * Read one file's bytes from a Machine's working tree. A thin wrapper over
 * `SandboxHandle.readFile`, which returns `null` for a missing file.
 */
export async function readMachineFile({
  handle,
  path,
}: {
  handle: SandboxHandle;
  path: string;
}): Promise<ReadMachineFileResult> {
  const content = await handle.readFile({ path });
  if (content === null) return { ok: false, reason: 'not_found' };
  return { ok: true, content };
}

/** Maps a failed exec's stderr to a `MutateMachinePathResult`, optionally treating a caller-supplied pattern as `already_exists` first. */
function mapMutateExecFailure(
  stderr: string,
  alreadyExistsPattern?: RegExp,
): MutateMachinePathResult {
  if (alreadyExistsPattern?.test(stderr)) {
    return { ok: false, reason: 'already_exists' };
  }
  if (/no such file or directory/i.test(stderr)) {
    return { ok: false, reason: 'not_found' };
  }
  return { ok: false, reason: 'exec_failed', detail: stderr.trim() || undefined };
}

/**
 * Create one directory on a Machine.
 *
 * `path` is an argv element, never shell-parsed; `--` stops a path that begins
 * with `-` being read as a flag (mirrors `listMachineDirectory`'s `ls` call).
 */
export async function createMachineDirectory({
  handle,
  path,
}: {
  handle: SandboxHandle;
  path: string;
}): Promise<MutateMachinePathResult> {
  return orTimedOut<MutateMachinePathResult>(async () => {
    const ran = await run(handle, 'mkdir', ['--', path]);
    if (ran.exitCode !== 0) {
      return mapMutateExecFailure(ran.stderr, /file exists/i);
    }
    return { ok: true };
  });
}

/**
 * `test -d <path>` (no `--`: `test` doesn't support it; `path` is a discrete
 * argv element, never shell-interpolated — same documented exception as
 * `machinePathExists` below).
 */
async function machineDirectoryExists(handle: SandboxHandle, path: string): Promise<boolean> {
  const ran = await run(handle, 'test', ['-d', path]);
  return ran.exitCode === 0;
}

/**
 * Create or overwrite one file's bytes on a Machine's working tree.
 *
 * The parent directory is preflighted (`test -d`) and a missing parent is
 * `not_found`, NEVER silently created: `SandboxHandle.writeFiles` is not a
 * plain write — the Sprite implementation retries a failed write after
 * `mkdir -p`-ing the file's parent, so without this guard a save against a
 * path whose folder a live terminal just deleted would quietly resurrect the
 * folder with only that file in it, instead of surfacing the route's
 * documented 404. (Benign TOCTOU, same class as `machinePathExists`: the
 * user's own sandbox can delete the parent between check and write, in which
 * case the driver's self-heal wins — there is no cross-tenant boundary here.)
 *
 * `writeFiles` has no stderr channel — it either resolves or throws — so a
 * throw is folded into `exec_failed`.
 */
export async function writeMachineFile({
  handle,
  path,
  content,
  noClobber = false,
}: {
  handle: SandboxHandle;
  path: string;
  content: string | Uint8Array;
  /**
   * `true` = CREATE semantics: an existing entry at `path` is `already_exists`,
   * never silently overwritten (the "New File" flow). Default `false` =
   * overwrite-is-save semantics (editor save, upload). Same `machinePathExists`
   * guard — and the same benign same-tenant TOCTOU — as move/copy's no-clobber.
   */
  noClobber?: boolean;
}): Promise<MutateMachinePathResult> {
  return orTimedOut<MutateMachinePathResult>(async () => {
    if (noClobber && (await machinePathExists(handle, path))) {
      return { ok: false, reason: 'already_exists' };
    }
    const lastSlash = path.lastIndexOf('/');
    const parent = lastSlash > 0 ? path.slice(0, lastSlash) : '/';
    if (!(await machineDirectoryExists(handle, parent))) {
      return { ok: false, reason: 'not_found' };
    }
    try {
      await handle.writeFiles([{ path, content }]);
      return { ok: true };
    } catch (error) {
      if (error instanceof SandboxCommandTimeoutError) throw error;
      return {
        ok: false,
        reason: 'exec_failed',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

/**
 * `test -e <path> -o -L <path>` (no `--`: `test` doesn't support it, and there
 * is no injection surface here — `path` is still a discrete argv element,
 * never shell-interpolated). Used by move/copy as a no-clobber guard on the
 * destination before the real op runs.
 *
 * `-L` is required alongside `-e`: every `test` file operator except `-h`/`-L`
 * follows symlinks, so `-e` alone reports `false` for a DANGLING symlink (one
 * whose target is missing) even though the symlink itself is a real directory
 * entry sitting at `path`. Without `-L`, the guard would miss that entry and
 * let `mv`/`cp` silently clobber it.
 *
 * This is a benign TOCTOU: two execs, not one atomic op. Worst case, the
 * user's own sandbox process creates something at `toPath` in the gap between
 * this check and the following `mv`/`cp`, which then clobbers it — there is no
 * cross-tenant boundary to violate here, and path confinement already happened
 * once, upstream in the route.
 */
async function machinePathExists(handle: SandboxHandle, path: string): Promise<boolean> {
  const ran = await run(handle, 'test', ['-e', path, '-o', '-L', path]);
  return ran.exitCode === 0;
}

/** Move (rename) `fromPath` to `toPath`, refusing to clobber an existing `toPath`. */
export async function moveMachinePath({
  handle,
  fromPath,
  toPath,
}: {
  handle: SandboxHandle;
  fromPath: string;
  toPath: string;
}): Promise<MutateMachinePathResult> {
  return orTimedOut<MutateMachinePathResult>(async () => {
    if (await machinePathExists(handle, toPath)) {
      return { ok: false, reason: 'already_exists' };
    }
    const ran = await run(handle, 'mv', ['-T', '--', fromPath, toPath]);
    if (ran.exitCode !== 0) {
      return mapMutateExecFailure(ran.stderr);
    }
    return { ok: true };
  });
}

/** Copy `fromPath` to `toPath` (recursively, preserving attributes), refusing to clobber an existing `toPath`. */
export async function copyMachinePath({
  handle,
  fromPath,
  toPath,
}: {
  handle: SandboxHandle;
  fromPath: string;
  toPath: string;
}): Promise<MutateMachinePathResult> {
  return orTimedOut<MutateMachinePathResult>(async () => {
    if (await machinePathExists(handle, toPath)) {
      return { ok: false, reason: 'already_exists' };
    }
    const ran = await run(handle, 'cp', ['-a', '--', fromPath, toPath]);
    if (ran.exitCode !== 0) {
      return mapMutateExecFailure(ran.stderr);
    }
    return { ok: true };
  });
}

export type MachineScopeCheckResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'escapes';
      /** Index into `paths` of the first escaping path, or -1 when the SCOPE ROOT itself resolves outside the boundary. */
      index: number;
    }
  | { ok: false; reason: 'exec_failed'; detail?: string };

/**
 * Verify — ON the machine — that each of `paths` still resolves inside
 * `scopeRoot`, AND that the scope root itself still resolves inside
 * `boundaryRoot`, once symlinks are followed.
 *
 * String confinement (`resolvePathWithinSync`) happens host-side and cannot
 * see the Sprite's filesystem: `/workspace/link/x` passes it even when `link`
 * is a symlink to `/etc`, and every later `readFile`/`mkdir`/`mv`/`cp` on the
 * machine FOLLOWS that link. This closes the gap by resolving with the
 * machine's own `realpath -m` (`-m` so a not-yet-existing final component —
 * a file about to be created, a move destination — still resolves through its
 * existing prefix) and re-checking containment against the RESOLVED roots.
 *
 * `boundaryRoot` is the OUTERMOST trust boundary and is what keeps a
 * symlinked scope root from moving the goalposts: comparing paths against the
 * resolved scope root alone would bless `/workspace/repo/passwd` when
 * `/workspace/repo` itself has been replaced by a symlink to `/etc` — the
 * paths "contain" perfectly, just in the wrong filesystem. Requiring the
 * resolved scope root to sit inside the resolved boundary (`/workspace`, which
 * the driver provisions as a real directory) closes that: a scope root that
 * resolves outside the boundary rejects as an escape (`index: -1`, no single
 * offending path). When `boundaryRoot === scopeRoot` (root scope) the extra
 * check is trivially true.
 *
 * Fails CLOSED: any exec failure or unparseable output (e.g. a path containing
 * a newline splits the line-per-path output) rejects rather than allows.
 * Benign TOCTOU, same class as `machinePathExists`: the user's own sandbox can
 * swap a symlink in after this check — no cross-tenant boundary exists inside
 * one Sprite.
 */
export async function verifyMachinePathsWithinScope({
  handle,
  boundaryRoot,
  scopeRoot,
  paths,
}: {
  handle: SandboxHandle;
  boundaryRoot: string;
  scopeRoot: string;
  paths: string[];
}): Promise<MachineScopeCheckResult> {
  if (paths.length === 0) return { ok: true };
  const ran = await orTimedOut(() => run(handle, 'realpath', ['-m', '--', boundaryRoot, scopeRoot, ...paths]));
  if ('ok' in ran) return { ok: false, reason: 'exec_failed', detail: 'the check took too long' };
  if (ran.exitCode !== 0) {
    return { ok: false, reason: 'exec_failed', detail: ran.stderr.trim() || undefined };
  }
  const lines = ran.stdout.split('\n').filter((line) => line.length > 0);
  if (lines.length !== paths.length + 2) {
    return { ok: false, reason: 'exec_failed', detail: 'unexpected realpath output shape' };
  }
  const [resolvedBoundary, resolvedRoot, ...resolved] = lines;
  const within = (child: string, parent: string) => child === parent || child.startsWith(`${parent}/`);
  if (!within(resolvedRoot, resolvedBoundary)) {
    return { ok: false, reason: 'escapes', index: -1 };
  }
  const index = resolved.findIndex((p) => !within(p, resolvedRoot));
  if (index !== -1) return { ok: false, reason: 'escapes', index };
  return { ok: true };
}

/**
 * Delete a path, recursively. `rm -rf` is idempotent by design — deleting an
 * already-missing path is a success, not a `not_found`; confirming with the
 * user before deleting is UI policy, not this lib's.
 */
export async function deleteMachinePath({
  handle,
  path,
}: {
  handle: SandboxHandle;
  path: string;
}): Promise<MutateMachinePathResult> {
  return orTimedOut<MutateMachinePathResult>(async () => {
    const ran = await run(handle, 'rm', ['-rf', '--', path]);
    if (ran.exitCode !== 0) {
      return mapMutateExecFailure(ran.stderr);
    }
    return { ok: true };
  });
}
