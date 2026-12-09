/**
 * The per-op PROJECTION a grant is bound to: the exact `args` object the
 * signer and the gate both hash, correlated with its `op`. A leaf of types
 * only: `grant.ts` verifies against a `GrantRequest` and `grant-args.ts`
 * builds one from a frame, and neither has to import the other for it (LEN-39
 * broke the `grant` ⇄ `grant-args` cycle). `grant-args.ts` re-exports these.
 */

export interface ExecGrantArgs {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly cwd: string | null;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number | null;
  readonly maxBytes: number | null;
}

export interface FsReadGrantArgs {
  readonly paths: readonly string[];
}

export interface FsWriteGrantFile {
  readonly path: string;
  readonly contentB64: string;
  readonly mode: number | null;
}

export interface FsWriteGrantArgs {
  readonly files: readonly FsWriteGrantFile[];
}

export interface PtyOpenGrantArgs {
  readonly cols: number;
  readonly rows: number;
  readonly cwd: string | null;
  readonly command: string | null;
  readonly args: readonly string[];
  /** The server's ephemeral X25519 key for this session's channel ([D-2]) — hashed with the rest, so the grant names the exact key exchange it authorizes. */
  readonly ephPub: string;
}

export type GrantArgs = ExecGrantArgs | FsReadGrantArgs | FsWriteGrantArgs | PtyOpenGrantArgs;

/**
 * The `{op, args}` pair a grant is bound to — `verifyGrant` hashes `args` and
 * compares `op`. Correlated per op so a signer cannot pair an exec projection
 * with an `fs_write` grant by accident.
 */
export type GrantRequest =
  | { readonly op: 'exec'; readonly args: ExecGrantArgs }
  | { readonly op: 'fs_read'; readonly args: FsReadGrantArgs }
  | { readonly op: 'fs_write'; readonly args: FsWriteGrantArgs }
  | { readonly op: 'pty_open'; readonly args: PtyOpenGrantArgs };
