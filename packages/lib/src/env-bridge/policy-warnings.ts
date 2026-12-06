/**
 * What a machine policy is quietly widening — said out loud (GA wave 3,
 * leaf 7; Codex P1 on #2584). Pure: a policy in, the lines a daemon should
 * print in. Nothing here refuses anything: both cases are the owner's
 * deliberate edit of their own file on their own machine, honoured as wave 1
 * ruled for the principals case. The daemon must simply be LOUD.
 *
 * - `principals_widen_d6` (wave 1): more than one principal named. Every one
 *   of them can run commands as the owner, subject to mode and ops; the
 *   server only ever binds the owner's sessions, so this widens nothing on
 *   the server side — remove the ones not meant.
 * - `root_is_home` (hardening A6): a root that IS the owner's home directory,
 *   or an ancestor of it. `enroll` scaffolds `roots: [cwd]`, so enrolling from
 *   `$HOME` scopes an agent to `.ssh`, the shell rc files and every project at
 *   once — and the policy parser refuses only `/` and `..`, so nothing else
 *   catches it. Honoured like the other two ([D-7]: the owner's machine, the
 *   owner's file), and said out loud at enrol, at connect and at `env policy`.
 * - `exec_allowlisted` (wave 3; widened with access levels): `exec` in `ops`.
 *   Commands are pre-approved by the policy only while the computer's access
 *   level in PageSpace is Full access, but then EVERY exec grant runs with no
 *   click. Said in one line naming the condition, the consequence and the way
 *   back — and since LEN-7 it is said in `ask` mode too, because a policy that
 *   lists commands removes the click at Full access whatever mode it is in
 *   (that was R-11's open half).
 * - `pty_preapproved` (M2): `pty_open` in `ops`. A terminal is every command
 *   at once, so `pty_open` is never scaffolded and never durably approvable
 *   (`approvalSubjects` is null for it); a policy that lists it lets PageSpace
 *   open an interactive shell on this machine without a click at Full access.
 *
 * Printed by `env connect` (which audits every code it prints as
 * `policy_warning:<code>`) and by `env policy`.
 *
 * Pure: the home directory is INJECTED, never read here.
 */
import type { MachinePolicy } from './policy-types';

export type PolicyWarningCode = 'principals_widen_d6' | 'exec_allowlisted' | 'pty_preapproved' | 'root_is_home';

export interface PolicyWarning {
  readonly code: PolicyWarningCode;
  readonly message: string;
}

export const EXEC_ALLOWLISTED_WARNING =
  'exec is in ops: while this computer\'s access level in PageSpace is Full access, commands run on this machine without a click — remove exec from ops to keep the approval prompt at every level';
/** Both steps, because in `allowlist` mode removing pty_open alone does not bring the question back: it denies every terminal. */
export const PTY_PREAPPROVED_WARNING =
  'pty_open is in ops: while this computer\'s access level in PageSpace is Full access, PageSpace can open an interactive terminal on this machine without a click — to be asked for each terminal at every level, set mode to "ask" and remove pty_open from ops';

/** The policy fields these warnings are decided from. */
export type PolicyWarningInput = Pick<MachinePolicy, 'mode' | 'ops' | 'principals' | 'roots'>;

export interface PolicyWarningOptions {
  /** The owner's home directory. Absent or empty ⇒ `root_is_home` is not decided at all: this module never guesses. */
  readonly homedir?: string | null;
}

/** Trailing slashes are not part of a directory's identity: `/home/u/` and `/home/u` are the same root. */
const trimSlashes = (path: string): string => {
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') end -= 1;
  return path.slice(0, end);
};

/** Is `root` the home directory itself, or a directory that CONTAINS it? */
function coversHome(root: string, homedir: string): boolean {
  const base = trimSlashes(root);
  const home = trimSlashes(homedir);
  return base === home || (base === '/' ? true : home.startsWith(`${base}/`));
}

/** The lines a daemon prints for this policy, in a fixed order. Empty when there is nothing to say. */
export function policyWarnings(policy: PolicyWarningInput, options: PolicyWarningOptions = {}): PolicyWarning[] {
  const warnings: PolicyWarning[] = [];
  if (policy.principals.length > 1) {
    warnings.push({
      code: 'principals_widen_d6',
      message:
        `[D-6] A machine is driven by its owner only, but this policy names ${policy.principals.length} principals (${policy.principals.join(', ')}): ` +
        "every one of them can run commands as you on this machine, subject to mode and ops. PageSpace itself only ever binds the environment owner's sessions, so extra principals here widen nothing on the server side; remove the ones you did not mean.",
    });
  }
  // Any mode but deny: the policy pre-approves commands whenever the level is Full access.
  if (policy.mode !== 'deny' && policy.ops.includes('exec')) {
    warnings.push({ code: 'exec_allowlisted', message: EXEC_ALLOWLISTED_WARNING });
  }
  if (policy.ops.includes('pty_open')) {
    warnings.push({ code: 'pty_preapproved', message: PTY_PREAPPROVED_WARNING });
  }
  const homedir = options.homedir;
  if (typeof homedir === 'string' && homedir.length > 0) {
    const wide = policy.roots.find((root) => coversHome(root, homedir));
    if (wide !== undefined) {
      warnings.push({
        code: 'root_is_home',
        message:
          // LEN-9: a write into a credential folder asks at every level, so the warning must not say otherwise.
          `A policy root (${wide}) covers your whole home directory: file operations run without a click anywhere inside it, which is every project on this machine at once. A write into a credential folder such as ~/.ssh still asks at every level. ` +
          'Narrow "roots" in the policy file to the specific project directories you meant, then restart the daemon.',
      });
    }
  }
  return warnings;
}
