/**
 * The machine owner's local policy — `~/.pagespace/env-policy.json` →
 * `MachinePolicy | null` (Local Environments epic, invariants 4 and 5).
 *
 * `null` means deny-all, and it is the answer to everything that is not a
 * fully recognized, trustworthy file: missing, unreadable, not JSON, refused
 * by the strict parser (`parseMachinePolicy`, pure core) — AND a file that
 * is not owned by the user running the daemon or is writable by group/world.
 * The last two matter because the policy is the machine's whole gate: if any
 * local process could edit it, any local process could widen what the cloud
 * may run here. The file is checked with an injected `stat` so the rule is
 * tested against every case, not just the happy path.
 *
 * The loader also computes the digest the daemon advertises in `hello`
 * (`policyDigest`): SHA-256 of the file bytes when the policy is in force,
 * empty when it is not — the server records it, so an operator can tell which
 * policy a machine was running under. It is informational: the server never
 * sees the policy and can never change it.
 *
 * WINDOWS. A Windows `stat` has no owner (`uid` is always 0) and its mode
 * bits reflect only the read-only attribute (a writable file is always
 * `0666`), so neither check can say anything there and both would refuse
 * every file. What protects a file on Windows is its ACL, and the one place
 * whose ACL is known without native code is the user's profile directory
 * (the user, SYSTEM and Administrators only, by default — unlike, say, a
 * folder at the root of a second drive, which Authenticated Users may
 * modify). So on Windows the trust rule is LOCATION: the file must lie inside
 * the profile (`outside_profile` otherwise), which the default
 * `~/.pagespace/…` always does. The location checked is the RESOLVED one
 * (`realpathSync.native`, both sides): a junction or symlink under the
 * profile that leads into a shared directory would otherwise pass a check
 * on the name while the open reads a file other users can edit (Codex P1 on
 * #3057). A path that cannot be resolved is not trusted. What remains is a
 * directory INSIDE the profile whose ACL the owner widened themselves —
 * reading ACLs needs native code. Roots may be written natively
 * (`"C:\\Users\\me\\proj"` or `"C:/Users/me/proj"`) and are translated to
 * bridge form (`platform-paths.ts`) before the strict parser sees them; a
 * root that cannot be (UNC, a stream, a device) or that is a whole drive
 * fails the parse like any other bad root.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { copyFile, mkdir, unlink, writeFile } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { dirname, posix, win32 } from 'node:path';
import { parseMachinePolicy, type MachinePolicy } from './lib-core.js';
import { policyWarnings, type PolicyWarning, type PolicyWarningInput, type PolicyWarningOptions } from './lib-core.js';
import { windowsToBridgePath } from './platform-paths.js';
import { trimTrailingSeparators } from './lib-core.js';

export const POLICY_FILE_NAME = 'env-policy.json';
export const POLICY_PATH_ENV_VAR = 'PAGESPACE_ENV_POLICY';

export type PolicyLoadReason = 'missing' | 'unreadable' | 'wrong_owner' | 'writable_by_others' | 'outside_profile' | 'invalid_json' | 'invalid_schema';

/** Owner, permission bits and content, ALL read from the SAME descriptor (CWE-367: no stat-then-read on the pathname). */
export interface OpenedPolicyFile {
  readonly uid: number;
  /** The full st_mode; only the permission bits are inspected. */
  readonly mode: number;
  readonly content: string;
  /**
   * The opened file's identity, from the SAME `fstat` — what binds the Windows
   * location check to the bytes that were read. Absent ⇒ not trusted on
   * Windows (POSIX does not need it: owner and mode already come from the fd).
   */
  readonly identity?: FileIdentity;
}

/** A file's identity: volume and file id (`bigint`: NTFS ids exceed 2^53). */
export interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Who is asking to trust a local file: the uid on POSIX; the platform and profile directory decide the Windows rule. */
export interface FileTrustContext {
  /** The uid the daemon runs as; on POSIX the file must be owned by it. */
  readonly uid: number;
  /** Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform | string;
  /** The user's profile directory, for the Windows rule; defaults to `os.homedir()`. */
  readonly homedir?: string;
  /** Windows: resolve every junction and link in a path; defaults to `realpathSync.native`. May throw (⇒ untrusted). */
  readonly realpath?: (path: string) => string;
  /** Windows: the identity of the file at a RESOLVED path, to compare with the one the descriptor opened; defaults to `statSync(…, { bigint: true })`. May throw (⇒ untrusted). */
  readonly identityOf?: (path: string) => FileIdentity;
}

export interface PolicyLoaderDeps extends FileTrustContext {
  readonly path: string;
  /** Open the file ONCE and return its fstat identity and content together; `null` when it does not exist; may throw (fails closed as `unreadable`). */
  readonly open: (path: string) => OpenedPolicyFile | null;
}

export interface LoadedPolicy {
  readonly path: string;
  /** `null` ⇒ deny-all. */
  readonly policy: MachinePolicy | null;
  /** Why `policy` is null; `null` when it is not. */
  readonly reason: PolicyLoadReason | null;
  /** SHA-256 hex of the file bytes when a policy is in force; `''` otherwise. */
  readonly digest: string;
}

/** Group or world write bits. Read bits are fine: the policy is not a secret, only its integrity matters. */
const WRITABLE_BY_OTHERS_MASK = 0o022;

function refused(path: string, reason: PolicyLoadReason): LoadedPolicy {
  return { path, policy: null, reason, digest: '' };
}

/** Whether `path` lies inside `dir`, Windows rules: resolved, case-insensitive, on a separator boundary. */
function isInsideWindowsDir(path: string, dir: string): boolean {
  const target = win32.resolve(path).toLowerCase();
  const base = trimTrailingSeparators(win32.resolve(dir).toLowerCase(), '\\');
  return target.startsWith(`${base}\\`);
}

/**
 * Why an opened local file (the policy, the approvals) must NOT be trusted,
 * or `null` when it may be. POSIX: owned by the daemon's uid and not
 * writable by group or world. Windows: inside the user's profile (see the
 * module comment). Shared by the policy loader and the approvals store so
 * the two files can never be held to different rules.
 */
export function untrustedFileReason(opened: OpenedPolicyFile, path: string, trust: FileTrustContext): 'wrong_owner' | 'writable_by_others' | 'outside_profile' | null {
  if ((trust.platform ?? process.platform) === 'win32') {
    const resolve = trust.realpath ?? realpathSync.native;
    const identityOf = trust.identityOf ?? ((resolved: string) => statSync(resolved, { bigint: true }));
    try {
      const real = resolve(path);
      if (!isInsideWindowsDir(real, resolve(trust.homedir ?? osHomedir()))) return 'outside_profile';
      // Bind the check to the BYTES (CodeRabbit on #3057): the in-profile
      // file the name resolves to NOW must be the very file the descriptor
      // read — a path retargeted between the open and the realpath would
      // otherwise vouch for bytes read from somewhere else.
      const held = opened.identity;
      if (held === undefined) return 'outside_profile';
      const named = identityOf(real);
      return named.dev === held.dev && named.ino === held.ino ? null : 'outside_profile';
    } catch {
      return 'outside_profile';
    }
  }
  if (opened.uid !== trust.uid) return 'wrong_owner';
  if ((opened.mode & WRITABLE_BY_OTHERS_MASK) !== 0) return 'writable_by_others';
  return null;
}

/**
 * A bare drive (`/c`) is the Windows filesystem root: as vacuous a root as
 * `/`. Tested on the NORMALIZED root, so `C:\.`, `C:\\` and `C:/./` — which
 * `confinePath` would normalize to `/c` — are refused too (Codex P2 on #3057).
 */
function isWholeDrive(bridge: string): boolean {
  return /^\/[a-z]$/i.test(trimTrailingSeparators(posix.normalize(bridge), '/'));
}

/**
 * On Windows, the parsed JSON with every root in bridge form; a root that
 * does not translate (or is a whole drive) becomes `''`, which the strict
 * parser refuses — so the whole policy is refused, never a partial one.
 * Identity elsewhere.
 */
function withPlatformRoots(parsed: unknown, platform: NodeJS.Platform | string): unknown {
  if (platform !== 'win32' || typeof parsed !== 'object' || parsed === null || !('roots' in parsed)) return parsed;
  const { roots } = parsed as { roots: unknown };
  if (!Array.isArray(roots)) return parsed;
  const translated = roots.map((root) => {
    if (typeof root !== 'string') return root;
    const bridge = windowsToBridgePath(root);
    return bridge === null || !bridge.startsWith('/') || isWholeDrive(bridge) ? '' : bridge;
  });
  return { ...(parsed as Record<string, unknown>), roots: translated };
}

export function loadMachinePolicy(deps: PolicyLoaderDeps): LoadedPolicy {
  const { path } = deps;
  let opened: OpenedPolicyFile | null;
  try {
    opened = deps.open(path);
  } catch {
    // ENOENT surfaces as null; any other open/fstat/read error fails closed.
    return refused(path, 'unreadable');
  }
  if (opened === null) return refused(path, 'missing');
  const untrusted = untrustedFileReason(opened, path, deps);
  if (untrusted !== null) return refused(path, untrusted);

  return decodeMachinePolicy(path, opened.content, deps.platform ?? process.platform);
}

/** Desktop already authenticated this policy through the enrollment's encrypted storage. */
export function decodeMachinePolicy(path: string, content: string, platform: NodeJS.Platform | string): LoadedPolicy {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return refused(path, 'invalid_json');
  }
  const policy = parseMachinePolicy(withPlatformRoots(parsed, platform));
  if (policy === null) return refused(path, 'invalid_schema');
  return { path, policy, reason: null, digest: createHash('sha256').update(content).digest('hex') };
}

/**
 * The production adapter: open the policy path ONCE with `O_NOFOLLOW` (a
 * symlink where the policy should be is refused, not followed), then read
 * ownership, mode and content from that one descriptor via `fstat` + read.
 * A local attacker who renames entries in the directory cannot swap the file
 * between a check and a read, because there is no second lookup by name
 * (CWE-367). `null` only for ENOENT; everything else throws (fail closed).
 */
export function openPolicyFile(path: string): OpenedPolicyFile | null {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && (error as { code: unknown }).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    return { uid: Number(stat.uid), mode: Number(stat.mode), identity: { dev: stat.dev, ino: stat.ino }, content: readFileSync(fd, 'utf8') };
  } finally {
    closeSync(fd);
  }
}

/** `PAGESPACE_ENV_POLICY` wins; otherwise `~/.pagespace/env-policy.json`. */
export function defaultPolicyPath(env: Readonly<Record<string, string | undefined>>, homedir: string): string {
  const fromEnv = env[POLICY_PATH_ENV_VAR]?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : `${homedir}/.pagespace/${POLICY_FILE_NAME}`;
}

/** One line a human can act on. Printed at daemon start and by `env policy`. */
export function describePolicyRefusal(reason: PolicyLoadReason, path: string): string {
  switch (reason) {
    case 'missing':
      return `No policy file at ${path}: every request will be denied (no_policy). Create one to allow work on this machine — see "pagespace env policy".`;
    case 'unreadable':
      return `The policy file at ${path} could not be read: every request will be denied.`;
    case 'wrong_owner':
      return `The policy file at ${path} is owned by another user, so it is ignored (deny-all). Only a file owned by the user running the daemon is trusted.`;
    case 'writable_by_others':
      return `The policy file at ${path} is writable by group or world, so it is ignored (deny-all). Fix with: chmod 600 ${path}`;
    case 'outside_profile':
      return `The policy file at ${path} is outside your user profile, where Windows cannot vouch that only you can edit it, so it is ignored (deny-all). Keep it under ${osHomedir()}.`;
    case 'invalid_json':
      return `The policy file at ${path} is not valid JSON, so it is ignored (deny-all).`;
    case 'invalid_schema':
      return `The policy file at ${path} is not a valid policy (unknown field, mode, op, or a non-absolute root), so it is ignored (deny-all).`;
  }
}

/** The strict parser over raw file text (roots translated on Windows, as the loader does); `null` for non-JSON exactly as for a refused schema. */
export function parseMachinePolicyText(content: string, platform: NodeJS.Platform | string = process.platform): MachinePolicy | null {
  try {
    return parseMachinePolicy(withPlatformRoots(JSON.parse(content), platform));
  } catch {
    return null;
  }
}

/**
 * The production writer for the scaffold `env enroll` leaves behind: the
 * directory 0700, the file 0600 — the permissions the loader above demands,
 * so what `enroll` writes is what `connect` will trust. Never overwrites
 * (`wx`): a policy that appeared between the check and the write is kept.
 */
export async function writePolicyFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, content, { mode: 0o600, flag: 'wx' });
}

/**
 * Move an existing policy aside so a fresh one can take its place: copied to
 * `backupPath` (never over an existing file — `COPYFILE_EXCL`) and only then
 * removed, so a failure part-way leaves the original where it was.
 */
export async function moveAsidePolicyFile(path: string, backupPath: string): Promise<void> {
  await copyFile(path, backupPath, fsConstants.COPYFILE_EXCL);
  await unlink(path);
}

/**
 * What this policy quietly widens, said out loud — the pure decision is
 * `policyWarnings` in the env-bridge core (one text for every surface): more
 * than one principal (D-6, wave 1), `exec` allowlisted (GA wave 3: every exec
 * grant runs WITHOUT the owner's click), and a root that covers the whole home
 * directory (hardening A6 — pass `homedir`, or that one is not decided at
 * all). All three are the owner's call and are honoured; every surface that
 * prints the policy prints these lines.
 */
export function describePolicyWarnings(policy: PolicyWarningInput, options: PolicyWarningOptions = {}, platform: NodeJS.Platform | string = process.platform): PolicyWarning[] {
  // Roots are bridge form on Windows, so the home directory they are compared with must be too.
  if (platform === 'win32' && typeof options.homedir === 'string') {
    const { homedir, ...rest } = options;
    const bridgeHome = windowsToBridgePath(homedir as string);
    if (bridgeHome === null) return policyWarnings(policy, rest);
    // Windows names are case-insensitive: `C:\users\ME` covers `C:\Users\me`.
    // The core compares exactly, so hand it the home spelled in the case of
    // the first root that covers it; the root text in the warning stays as
    // the owner wrote it (CodeRabbit on #3057).
    const home = trimTrailingSeparators(bridgeHome, '/');
    const covering = policy.roots.map((root) => trimTrailingSeparators(root, '/')).find((root) => {
      const r = root.toLowerCase();
      const h = home.toLowerCase();
      return h === r || h.startsWith(`${r}/`);
    });
    return policyWarnings(policy, { ...rest, homedir: covering === undefined ? bridgeHome : `${covering}${home.slice(covering.length)}` });
  }
  return policyWarnings(policy, options);
}
