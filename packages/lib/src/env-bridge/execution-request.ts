/**
 * The shape of an execution request, before and after `decideExecution`
 * normalizes it. A leaf of types only: `decide-execution.ts` produces a
 * `NormalizedRequest` and the approval subjects read one, and neither has to
 * import the other for it (LEN-39 broke that cycle).
 */
import type { GrantOp } from './grant';

export interface ExecutionRequest {
  readonly op: GrantOp;
  /** Required (non-blank) for `exec`. */
  readonly cmd?: string;
  readonly args?: readonly string[];
  /** Working directory; defaults to the machine's first root. */
  readonly cwd?: string;
  /** File paths named by fs operations; required (non-empty) for `fs_read` / `fs_write`. Each must confine. */
  readonly paths?: readonly string[];
  /**
   * The POSIX mode each written file asks for, index-aligned with `paths` and
   * present for `fs_write` ONLY (hardening A1). `null` where the request named
   * no mode. A length that does not match `paths`, or an entry that is not a
   * non-negative integer or `null`, is `malformed`.
   */
  readonly writeModes?: readonly (number | null)[];
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export interface NormalizedRequest {
  readonly op: GrantOp;
  readonly cmd?: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly paths: readonly string[];
  /** The requested modes, index-aligned with `paths`; present for `fs_write` only. Inside `canonicalizeArgs`, so an approval cannot be replayed at another mode. */
  readonly writeModes?: readonly (number | null)[];
  readonly env: Readonly<Record<string, string>>;
  /** Always a positive integer ≤ the owner's cap. */
  readonly timeoutMs: number;
  /** Always a positive integer ≤ the owner's cap. */
  readonly maxBytes: number;
  /** True when a requested limit was not honoured as given (too large, or bogus). */
  readonly clamped: boolean;
}
