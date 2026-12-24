/**
 * The declarative tool-table row: every sandbox git/gh tool is one of these data
 * rows. A single generator (../generate-tools.ts) turns rows into AI-SDK tool()
 * objects, wiring each row's validator once into BOTH the zod schema and the
 * execute path so validator drift is structurally impossible. Adding a tool is
 * adding a row — the file cannot re-grow into 1775 lines of hand-written blocks.
 */
import type { z } from 'zod';
import type { ValidationResult } from '../core/validators';
import type { GitHubClient } from '../api/github-client';
import type { ApiOutput } from '../api/shared';

export type GitCmd = 'git' | 'gh';
export type ExecKind = 'local' | 'token';
export type ToolGroup =
  | 'repo'
  | 'worktree'
  | 'history'
  | 'remote'
  | 'pr'
  | 'actions'
  | 'issues'
  | 'repos-search';

/**
 * A pure argv build result. Most tools always produce args; the two
 * destination-path tools (clone, init) may deny with `path_escape` — expressed
 * as data here so buildArgs stays pure (no thrown effects).
 */
export type BuildArgsResult = { args: string[] } | { error: string; reason?: 'path_escape' };

interface ToolRowBase {
  key: string;
  group: ToolGroup;
  description: string;
  schema: z.ZodObject;
  /** Pure precondition check — wired into the schema refine AND execute. */
  validate?: (input: unknown) => ValidationResult;
}

/** Runs `git`/`gh` in a working tree, so it needs a machine. The generator gives every such row `environmentId`. */
export interface MachineToolRow extends ToolRowBase {
  cmd: GitCmd;
  exec: ExecKind;
  /** Pure argv builder — never reaches for an effect. */
  buildArgs: (input: unknown) => BuildArgsResult;
}

/** Talks to the GitHub API from the server and never resolves a sandbox (#3320). It names its repository. */
export interface ApiToolRow extends ToolRowBase {
  exec: 'api';
  run: (gh: GitHubClient, input: unknown) => Promise<ApiOutput>;
}

export type GitToolRow = MachineToolRow | ApiToolRow;

/**
 * Type-safe row builders: they tie `schema`, `validate` and `buildArgs`/`run`
 * to the schema's inferred input type at the definition site, then erase to the
 * untyped row the registry array and generator consume. The single `as unknown`
 * in each is the erasure boundary — no `any` leaks into callers.
 */
export function defineRow<S extends z.ZodObject>(def: {
  key: string;
  group: ToolGroup;
  cmd: GitCmd;
  exec: ExecKind;
  description: string;
  schema: S;
  validate?: (input: z.infer<S>) => ValidationResult;
  buildArgs: (input: z.infer<S>) => BuildArgsResult;
}): MachineToolRow {
  return def as unknown as MachineToolRow;
}

export function defineApiRow<S extends z.ZodObject>(def: {
  key: string;
  group: ToolGroup;
  description: string;
  schema: S;
  validate?: (input: z.infer<S>) => ValidationResult;
  run: (gh: GitHubClient, input: z.infer<S>) => Promise<ApiOutput>;
}): ApiToolRow {
  return { ...def, exec: 'api' } as unknown as ApiToolRow;
}
